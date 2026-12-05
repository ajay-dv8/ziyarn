import { and, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "@repo/database";
import {
  agents,
  dataSourceTables,
  dataSources,
  documentChunks,
  embeddings,
  knowledgeDocuments,
  payments,
  products,
} from "@repo/database/schema";
import { chunkText } from "@repo/api/knowledge/chunker";
import type { KnowledgeEmbedder } from "@repo/api/knowledge/server";
import { EMBEDDING_DIMENSIONS } from "@repo/api/ai/schemas";
import {
  MAX_DOCUMENT_CHARS,
  MAX_DOCUMENT_CHUNKS,
} from "@repo/api/knowledge/schemas";
import type { SessionWithUser } from "@repo/api/domains/server";
import {
  findDomainAccess,
  roleCanEditDomainData,
} from "@repo/api/workspaces/access";

import { parsePostgresConnectionUrl } from "@repo/api/datasources/connection-url";
import { decryptJson, encryptJson } from "@repo/api/datasources/crypto";
import { createDriver } from "@repo/api/datasources/drivers";
import type { AnyConnection } from "@repo/api/datasources/drivers/types";
import {
  connectionSummary,
  isRelevantTable,
} from "@repo/api/datasources/relevance";
import { isEmailColumn, isNameColumn } from "@repo/api/customers/schemas";
import { upsertCustomers } from "@repo/api/customers/server";
import {
  mapProductColumns,
  mapProductRow,
  type MappedProduct,
} from "@repo/api/datasources/product-columns";
import {
  mapOrderColumns,
  mapOrderRow,
  type MappedOrder,
} from "@repo/api/datasources/order-columns";
import {
  SAMPLE_ROW_LIMIT,
  type ConnectDataSourceInput,
  type DeleteDataSourceInput,
  type ListDataSourcesInput,
  type SyncDataSourceInput,
  type UpdateDataSourceTablesInput,
} from "@repo/api/datasources/schemas";

/** Max rows scanned per table when importing contacts into the customer list. */
const CONTACT_IMPORT_LIMIT = 200;

export class DataSourceServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DataSourceServiceError";
  }
}

/**
 * Upserts database-synced products by (domainId, externalKey). Manual
 * products (externalKey null) are never touched. Returns the set of keys
 * seen this run so callers can deactivate vanished ones.
 */
async function upsertSyncedProducts(
  db: Database,
  input: {
    domainId: string;
    dataSourceId: string;
    currency: "ghs" | "usd" | "eur" | "gbp";
    rows: MappedProduct[];
  },
): Promise<number> {
  if (input.rows.length === 0) return 0;

  await db
    .insert(products)
    .values(
      input.rows.map((row) => ({
        domainId: input.domainId,
        dataSourceId: input.dataSourceId,
        externalKey: row.externalKey,
        name: row.name,
        description: row.description,
        imageUrl: row.imageUrl,
        productUrl: row.productUrl,
        priceCents: row.priceCents,
        currency: input.currency,
        active: row.active,
        availability: row.availability,
      })),
    )
    .onConflictDoUpdate({
      target: [products.domainId, products.externalKey],
      set: {
        name: sql`excluded.name`,
        description: sql`excluded.description`,
        imageUrl: sql`excluded.image_url`,
        // A source without a URL column must not erase a URL the owner entered.
        productUrl: sql`coalesce(excluded.product_url, ${products.productUrl})`,
        priceCents: sql`excluded.price_cents`,
        currency: sql`excluded.currency`,
        active: sql`excluded.active`,
        availability: sql`excluded.availability`,
        updatedAt: new Date(),
      },
    });

  return input.rows.length;
}

/**
 * Upserts database-synced orders by (domainId, externalKey). Orders without
 * an external key are never touched. Returns the number of rows processed.
 */
export async function upsertSyncedOrders(
  db: Database,
  input: {
    domainId: string;
    dataSourceId: string;
    rows: MappedOrder[];
  },
): Promise<number> {
  if (input.rows.length === 0) return 0;

  // Last row wins when the same external key appears twice in one batch.
  const byExternalKey = new Map<string, MappedOrder>();
  for (const row of input.rows) byExternalKey.set(row.externalKey, row);

  await db
    .insert(payments)
    .values(
      [...byExternalKey.values()].map((row) => ({
        domainId: input.domainId,
        externalKey: row.externalKey,
        email: row.email,
        description: row.description,
        amountMinor: row.amountMinor,
        currency: row.currency,
        status: row.status as "pending" | "requires_payment" | "paid" | "failed",
        createdAt: row.createdAt ?? new Date(),
      })),
    )
    .onConflictDoUpdate({
      target: [payments.domainId, payments.externalKey],
      set: {
        email: sql`excluded.email`,
        description: sql`excluded.description`,
        amountMinor: sql`excluded.amount_minor`,
        currency: sql`excluded.currency`,
        status: sql`excluded.status`,
        updatedAt: new Date(),
      },
    });

  return input.rows.length;
}

const unauthorized = () =>
  new DataSourceServiceError(401, "UNAUTHORIZED", "You must be signed in");
const forbidden = () =>
  new DataSourceServiceError(
    403,
    "FORBIDDEN",
    "You are not a member of this domain's workspace",
  );
const forbiddenMutation = () =>
  new DataSourceServiceError(
    403,
    "FORBIDDEN",
    "Viewers can only read this domain",
  );
const domainNotFound = () =>
  new DataSourceServiceError(404, "DOMAIN_NOT_FOUND", "Domain not found");
const agentNotFound = () =>
  new DataSourceServiceError(404, "AGENT_NOT_FOUND", "Agent not found");
const sourceNotFound = () =>
  new DataSourceServiceError(404, "DATA_SOURCE_NOT_FOUND", "Data source not found");

const vectorLiteral = (values: number[]) =>
  sql`${`[${values.join(",")}]`}::vector`;

function toConnection(input: ConnectDataSourceInput): AnyConnection {
  switch (input.type) {
    case "postgres":
      return {
        type: "postgres",
        host: input.host,
        port: input.port,
        database: input.database,
        username: input.username,
        password: input.password,
      };
    case "neon":
    case "supabase":
      return parsePostgresConnectionUrl(input.url);
    case "mysql":
      return {
        type: "mysql",
        host: input.host,
        port: input.port,
        database: input.database,
        username: input.username,
        password: input.password,
      };
    case "mongodb":
      return { type: "mongodb", uri: input.uri, database: input.database };
    case "convex":
      return {
        type: "convex",
        url: input.url,
        deployKey: input.deployKey,
      };
  }
}

export function createDataSourcesService(deps: {
  db: Database;
  getSession: (headers: Headers) => Promise<SessionWithUser>;
  resolveEmbedder: (agentId: string) => Promise<KnowledgeEmbedder>;
}) {
  const { db, getSession, resolveEmbedder } = deps;

  const requireAgentAccess = async (
    domainId: string,
    agentId: string | null,
    headers: Headers,
    mutate = false,
  ): Promise<void> => {
    const session = await getSession(headers);
    if (!session) throw unauthorized();

    const access = await findDomainAccess(db, domainId, session.user.id);
    if (access.kind === "not_found") throw domainNotFound();
    if (access.kind === "forbidden") throw forbidden();
    if (mutate && !roleCanEditDomainData(access.role)) {
      throw forbiddenMutation();
    }

    if (agentId !== null) {
      const [agent] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.domainId, domainId)))
        .limit(1);
      if (!agent) throw agentNotFound();
    }
  };

  const requireSourceAccess = async (
    domainId: string,
    dataSourceId: string,
    headers: Headers,
    mutate = true,
  ) => {
    await requireAgentAccess(domainId, null, headers, mutate);
    const [source] = await db
      .select()
      .from(dataSources)
      .innerJoin(
        agents,
        and(eq(dataSources.agentId, agents.id), eq(agents.domainId, domainId)),
      )
      .where(eq(dataSources.id, dataSourceId))
      .limit(1);
    if (!source) throw sourceNotFound();
    const row = source.data_sources;
    void source.agents;
    return row;
  };

  /** Builds the knowledge text for one table: schema + sample rows. */
  function tableDocumentText(params: {
    label: string;
    tableName: string;
    columns: Array<{ name: string; type: string }> | null;
    rowCount: number | null;
    rows: Record<string, unknown>[];
  }): string {
    const columnLine = params.columns?.length
      ? params.columns.map((col) => `${col.name} (${col.type})`).join(", ")
      : "unknown — infer from sample rows below";
    const samples = params.rows.length
      ? params.rows
          .map((row) => JSON.stringify(row))
          .join("\n")
          .slice(0, MAX_DOCUMENT_CHARS / 2)
      : "(no rows)";
    return [
      `Database table "${params.tableName}" from connected database "${params.label}".`,
      `Columns: ${columnLine}`,
      `Row count: ${params.rowCount ?? "unknown"}.`,
      "",
      "Sample rows:",
      samples,
      "",
      `Use this table to answer customer questions about ${params.tableName.replace(/_/g, " ")}.`,
    ]
      .join("\n")
      .slice(0, MAX_DOCUMENT_CHARS);
  }

  /** Chunks + embeds + stores a synced table document. */
  async function ingestTableDocument(params: {
    agentId: string;
    embedder: KnowledgeEmbedder;
    dataSourceId: string;
    tableName: string;
    text: string;
  }): Promise<number> {
    let chunks = chunkText(params.text);
    if (chunks.length === 0) return 0;
    if (chunks.length > MAX_DOCUMENT_CHUNKS) {
      chunks = chunks.slice(0, MAX_DOCUMENT_CHUNKS);
    }

    const vectors = await params.embedder.embed(chunks);
    if (
      vectors.length !== chunks.length ||
      vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)
    ) {
      throw new DataSourceServiceError(
        502,
        "EMBEDDING_FAILED",
        `The embedding model must return one ${EMBEDDING_DIMENSIONS}-dimension vector per chunk`,
      );
    }

    const [document] = await db
      .insert(knowledgeDocuments)
      .values({
        agentId: params.agentId,
        dataSourceId: params.dataSourceId,
        source: `[DB] ${params.tableName}`,
        title: params.tableName,
      })
      .returning({ id: knowledgeDocuments.id });
    if (!document) {
      throw new DataSourceServiceError(500, "INSERT_FAILED", "Failed to store table document");
    }

    const inserted = await db
      .insert(documentChunks)
      .values(
        chunks.map((text, index) => ({
          documentId: document.id,
          text,
          position: String(index),
        })),
      )
      .returning({ id: documentChunks.id });

    await db.insert(embeddings).values(
      inserted.map((chunk, index) => ({
        chunkId: chunk.id,
        model: params.embedder.model,
        embedding: vectorLiteral(vectors[index] ?? []),
      })),
    );

    return inserted.length;
  }

  return {
    /** Tests the connection, introspects tables, and saves the data source. */
    connect: async (input: ConnectDataSourceInput, headers: Headers) => {
      await requireAgentAccess(input.domainId, input.agentId, headers, true);

      if (input.type === "convex") {
        const hostname = new URL(input.url).hostname;
        if (hostname.endsWith(".convex.site")) {
          throw new DataSourceServiceError(
            400,
            "INVALID_CONVEX_URL",
            "That is your site URL — use the deployment URL ending in .convex.cloud instead",
          );
        }
      }

      let connection: AnyConnection;
      try {
        connection = toConnection(input);
      } catch (error) {
        throw new DataSourceServiceError(
          400,
          "INVALID_CONNECTION_URL",
          error instanceof Error
            ? error.message
            : "Invalid database connection string",
        );
      }

      const driver = await createDriver(connection);
      try {
        try {
          await driver.testConnection();
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Could not connect to the database";
          const supabaseHint =
            input.type === "supabase" &&
            /ENETUNREACH|EHOSTUNREACH/i.test(message)
              ? " Supabase direct connections are IPv6-only — use the pooler connection string from Project Settings → Database (port 6543)."
              : "";
          throw new DataSourceServiceError(
            400,
            "CONNECTION_FAILED",
            `Could not connect: ${message}${supabaseHint}`,
          );
        }

        const tables = await driver.listTables();

        const summary = connectionSummary(connection);

        const credentialsEncrypted = encryptJson(connection);
        const [source] = await db
          .insert(dataSources)
          .values({
            agentId: input.agentId,
            type: input.type,
            label: input.label,
            host: summary.host,
            databaseName: summary.databaseName,
            credentialsEncrypted,
            status: "connected",
          })
          .returning();
        if (!source) {
          throw new DataSourceServiceError(500, "INSERT_FAILED", "Failed to save data source");
        }

        const inserted = await db
          .insert(dataSourceTables)
          .values(
            tables.map((table) => ({
              dataSourceId: source.id,
              tableName: table.name,
              columnsJson: table.columns,
              rowCount: table.rowCount,
              relevant: isRelevantTable(table.name),
              included: isRelevantTable(table.name),
              includeProducts:
                mapProductColumns(table.columns) !== null,
            })),
          )
          .returning();

        return { source, tables: inserted };
      } finally {
        await driver.close();
      }
    },

    /** Lists the data sources of an agent with their table selections. */
    list: async (input: ListDataSourcesInput, headers: Headers) => {
      await requireAgentAccess(input.domainId, input.agentId, headers);

      const sources = await db
        .select()
        .from(dataSources)
        .where(eq(dataSources.agentId, input.agentId));

      const sourceIds = sources.map((source) => source.id);
      const tables =
        sourceIds.length === 0
          ? []
          : await db
              .select({
                dataSourceId: dataSourceTables.dataSourceId,
                id: dataSourceTables.id,
                tableName: dataSourceTables.tableName,
                columnsJson: dataSourceTables.columnsJson,
                rowCount: dataSourceTables.rowCount,
                relevant: dataSourceTables.relevant,
                included: dataSourceTables.included,
                includeProducts: dataSourceTables.includeProducts,
              })
              .from(dataSourceTables)
              .where(inArray(dataSourceTables.dataSourceId, sourceIds));

      const tablesBySource = new Map<string, (typeof tables)[number][]>();
      for (const table of tables) {
        const group = tablesBySource.get(table.dataSourceId) ?? [];
        group.push(table);
        tablesBySource.set(table.dataSourceId, group);
      }

      return sources.map((source) => ({
        ...source,
        credentialsEncrypted: undefined,
        tables: (tablesBySource.get(source.id) ?? []).map((table) => ({
          id: table.id,
          tableName: table.tableName,
          columnsJson: table.columnsJson,
          rowCount: table.rowCount,
          relevant: table.relevant,
          included: table.included,
          includeProducts: table.includeProducts,
          productEligible:
            mapProductColumns(
              (table.columnsJson as Array<{ name: string; type: string }> | null) ?? [],
            ) !== null,
        })),
      }));
    },

    /** Persists user table selection before/without sync. */
    updateTables: async (
      input: UpdateDataSourceTablesInput,
      headers: Headers,
    ) => {
      const source = await requireSourceAccess(
        input.domainId,
        input.dataSourceId,
        headers,
      );

      const byTableName = new Map<
        string,
        {
          tableName: string;
          included?: boolean;
          includeProducts?: boolean;
          includeOrders?: boolean;
        }
      >();
      for (const selection of input.selections) {
        const previous = byTableName.get(selection.tableName);
        byTableName.set(selection.tableName, {
          tableName: selection.tableName,
          included: selection.included ?? previous?.included,
          includeProducts:
            selection.includeProducts ?? previous?.includeProducts,
          includeOrders: selection.includeOrders ?? previous?.includeOrders,
        });
      }
      const selections = [...byTableName.values()].map((selection) => ({
        table_name: selection.tableName,
        included: selection.included ?? null,
        include_products: selection.includeProducts ?? null,
        include_orders: selection.includeOrders ?? null,
      }));

      // One statement; omitted fields keep their stored value. Duplicate table
      // names are collapsed above so the last selection wins deterministically.
      await db.execute(sql`
        UPDATE ${dataSourceTables} AS table_row
        SET "included" = COALESCE(selection_row.included, table_row."included"),
            "include_products" = COALESCE(selection_row.include_products, table_row."include_products"),
            "include_orders" = COALESCE(selection_row.include_orders, table_row."include_orders")
        FROM jsonb_to_recordset(${JSON.stringify(selections)}::jsonb) AS selection_row(
          table_name text,
          included boolean,
          include_products boolean,
          include_orders boolean
        )
        WHERE table_row."data_source_id" = ${source.id}
          AND table_row."table_name" = selection_row.table_name
      `);

      return { ok: true };
    },

    /**
     * Re-introspects the database, samples included tables, and replaces the
     * derived knowledge documents. Embeds schema + sample rows per table so
     * answer_knowledge can use live catalog data.
     */
    sync: async (input: SyncDataSourceInput, headers: Headers) => {
      const source = await requireSourceAccess(
        input.domainId,
        input.dataSourceId,
        headers,
      );
      const domainIdForContacts = input.domainId;

      const connection = decryptJson<AnyConnection>(
        source.credentialsEncrypted,
      );
      const driver = await createDriver(connection);
      const embedder = await resolveEmbedder(source.agentId);

      try {
        const tables = await db
          .select()
          .from(dataSourceTables)
          .where(eq(dataSourceTables.dataSourceId, source.id));
        const included = tables.filter((table) => table.included);
        if (included.length === 0) {
          throw new DataSourceServiceError(
            400,
            "NO_TABLES_SELECTED",
            "Select at least one table to sync",
          );
        }

        let freshTables: Awaited<ReturnType<typeof driver.listTables>> = [];
        try {
          freshTables = await driver.listTables();
        } catch {
          // keep stale metadata rather than failing the whole sync
        }

        // Replace previous sync's documents so they never duplicate.
        await db
          .delete(knowledgeDocuments)
          .where(eq(knowledgeDocuments.dataSourceId, source.id));

        let documentsCreated = 0;
        const skipped: Array<{ tableName: string; error: string }> = [];
        for (const table of included) {
          const fresh = freshTables.find(
            (candidate) => candidate.name === table.tableName,
          );
          const columns =
            fresh?.columns ??
            (table.columnsJson as Array<{ name: string; type: string }> | null);
          const rowCount = fresh?.rowCount ?? table.rowCount;
          let rows: Record<string, unknown>[] = [];

          // One unreadable table must not abort the whole sync — record it
          // and continue so the rest of the catalog still becomes knowledge.
          try {
            rows = await driver.sampleRows(table.tableName, SAMPLE_ROW_LIMIT);
            const text = tableDocumentText({
              label: source.label,
              tableName: table.tableName,
              columns,
              rowCount,
              rows,
            });
            await ingestTableDocument({
              agentId: source.agentId,
              embedder,
              dataSourceId: source.id,
              tableName: table.tableName,
              text,
            });
            documentsCreated += 1;
          } catch (error) {
            skipped.push({
              tableName: table.tableName,
              error: error instanceof Error ? error.message : "read failed",
            });
          }

          // Contact import: tables with an email column feed the domain's
          // customer list (source "database"). Best-effort — never blocks sync.
          if (domainIdForContacts && columns?.some((col) => isEmailColumn(col.name))) {
            try {
              const emailCol = columns.find((col) => isEmailColumn(col.name))!.name;
              const nameCol = columns.find((col) => isNameColumn(col.name))?.name;
              const contactRows = await driver.sampleRows(
                table.tableName,
                CONTACT_IMPORT_LIMIT,
              );
              await upsertCustomers(db, {
                domainId: domainIdForContacts,
                source: "database",
                sourceLabel: `${table.tableName} (${source.label})`,
                rows: contactRows.map((row) => ({
                  email:
                    typeof row[emailCol] === "string"
                      ? (row[emailCol] as string)
                      : "",
                  name:
                    nameCol && typeof row[nameCol] === "string"
                      ? (row[nameCol] as string)
                      : null,
                })),
              });
            } catch {
              // Contact import is opportunistic; skip failures silently.
            }
          }
        }

        if (documentsCreated === 0 && skipped.length > 0) {
          throw new DataSourceServiceError(
            502,
            "SYNC_FAILED",
            `Could not read any selected table. First error: ${skipped[0]?.error}`,
          );
        }

        // Refresh stored metadata for all known tables in one statement.
        const freshById = new Map<
          string,
          { columnsJson: unknown; rowCount: number | null }
        >();
        for (const table of tables) {
          const fresh = freshTables.find(
            (candidate) => candidate.name === table.tableName,
          );
          if (fresh) {
            freshById.set(table.id, {
              columnsJson: fresh.columns,
              rowCount: fresh.rowCount,
            });
          }
        }
        if (freshById.size > 0) {
          const freshRows = [...freshById.entries()].map(([id, fresh]) => ({
            id,
            columns_json: fresh.columnsJson,
            row_count: fresh.rowCount,
          }));
          await db.execute(sql`
            UPDATE ${dataSourceTables} AS table_row
            SET "columns_json" = fresh.columns_json,
                "row_count" = fresh.row_count
            FROM jsonb_to_recordset(${JSON.stringify(freshRows)}::jsonb) AS fresh(
              id uuid,
              columns_json jsonb,
              row_count integer
            )
            WHERE table_row."id" = fresh.id
          `);
        }

        await db
          .update(dataSources)
          .set({ lastSyncedAt: new Date(), updatedAt: new Date() })
          .where(eq(dataSources.id, source.id));

        return { ok: true, documentsCreated, skipped };
      } finally {
        await driver.close();
      }
    },

    /**
     * Lightweight contact-only fetch: reads email-bearing tables from every
     * data source attached to the domain's agents and upserts them into the
     * customer list. No documents are re-embedded.
     */
    syncContacts: async (input: { domainId: string }, headers: Headers) => {
      await requireAgentAccess(input.domainId, null, headers, true);

      const sources = await db
        .select({
          id: dataSources.id,
          label: dataSources.label,
          credentialsEncrypted: dataSources.credentialsEncrypted,
        })
        .from(dataSources)
        .innerJoin(agents, eq(dataSources.agentId, agents.id))
        .where(eq(agents.domainId, input.domainId));

      const results: Array<{
        label: string;
        imported: number;
        error?: string;
      }> = [];
      let totalImported = 0;

      for (const source of sources) {
        try {
          const connection = decryptJson<AnyConnection>(
            source.credentialsEncrypted,
          );
          const driver = await createDriver(connection);
          try {
            const tables = await driver.listTables();
            let importedForSource = 0;
            for (const table of tables) {
              const emailColumn = table.columns.find((col) =>
                isEmailColumn(col.name),
              );
              if (!emailColumn) continue;
              const nameColumn = table.columns.find((col) => isNameColumn(col.name));
              const rows = await driver.sampleRows(
                table.name,
                CONTACT_IMPORT_LIMIT,
              );
              const inserted = await upsertCustomers(db, {
                domainId: input.domainId,
                source: "database",
                sourceLabel: `${table.name} (${source.label})`,
                rows: rows.map((row) => ({
                  email:
                    typeof row[emailColumn.name] === "string"
                      ? (row[emailColumn.name] as string)
                      : "",
                  name:
                    nameColumn && typeof row[nameColumn.name] === "string"
                      ? (row[nameColumn.name] as string)
                      : null,
                })),
              });
              importedForSource += inserted;
            }
            totalImported += importedForSource;
            results.push({
              label: source.label,
              imported: importedForSource,
            });
          } finally {
            await driver.close();
          }
        } catch (error) {
          results.push({
            label: source.label,
            imported: 0,
            error:
              error instanceof Error
                ? error.message.slice(0, 240)
                : "could not read source",
          });
        }
      }

      return { totalImported, sources: results };
    },

    /**
     * Product-only fetch: reads name+price tables from every data source
     * attached to the domain's agents and upserts them into the catalog.
     * Rows that vanish from the source are deactivated, never deleted.
     */
    syncProducts: async (
      input: { domainId: string; currency: "ghs" | "usd" | "eur" | "gbp" },
      headers: Headers,
    ) => {
      await requireAgentAccess(input.domainId, null, headers, true);

      const sources = await db
        .select({
          id: dataSources.id,
          label: dataSources.label,
          credentialsEncrypted: dataSources.credentialsEncrypted,
        })
        .from(dataSources)
        .innerJoin(agents, eq(dataSources.agentId, agents.id))
        .where(eq(agents.domainId, input.domainId));

      const results: Array<{
        label: string;
        imported: number;
        error?: string;
      }> = [];
      let totalUpserted = 0;
      let totalMarkedUnavailable = 0;

      for (const source of sources) {
        const seenKeys = new Set<string>();
        const skippedTables: string[] = [];
        let importedForSource = 0;
        let mappedTables = 0;

        try {
          let connection: AnyConnection;
          try {
            connection = decryptJson<AnyConnection>(
              source.credentialsEncrypted,
            );
          } catch (error) {
            throw new Error(
              `decrypting credentials: ${
                error instanceof Error ? error.message : "unknown"
              }`,
            );
          }
          const driver = await createDriver(connection);
          try {
            // Only tables the user flagged for product sync are considered.
            const selected = await db
              .select({ tableName: dataSourceTables.tableName })
              .from(dataSourceTables)
              .where(
                and(
                  eq(dataSourceTables.dataSourceId, source.id),
                  eq(dataSourceTables.includeProducts, true),
                ),
              );
            if (selected.length === 0) {
              results.push({
                label: source.label,
                imported: 0,
                error: "no product tables selected",
              });
              continue;
            }
            const selectedNames = new Set(selected.map((sel) => sel.tableName));

            let tables: Awaited<ReturnType<typeof driver.listTables>>;
            try {
              tables = await driver.listTables();
            } catch (error) {
              throw new Error(
                `listing tables: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
            for (const table of tables) {
              if (!selectedNames.has(table.name)) continue;
              const mapping = mapProductColumns(table.columns);
              if (!mapping) continue;
              mappedTables += 1;

              let rows: Record<string, unknown>[] = [];
              try {
                rows = await driver.sampleRows(
                  table.name,
                  CONTACT_IMPORT_LIMIT,
                );
              } catch (error) {
                // Transient read failures skip the table; other tables and
                // sources still sync.
                console.error(
                  `[syncProducts] skipping table ${table.name}:`,
                  error,
                );
                skippedTables.push(table.name);
                continue;
              }
              // Dedupe by externalKey within the batch — sources without a
              // usable id column fall back to slugged names, and duplicate
              // conflict targets would make the upsert fail ("cannot affect
              // row a second time"). Last row wins.
              const byKey = new Map<string, MappedProduct>();
              for (const row of rows) {
                const mapped = mapProductRow({
                  row,
                  tableName: table.name,
                  mapping,
                });
                if (!mapped) continue;
                seenKeys.add(mapped.externalKey);
                byKey.set(mapped.externalKey, mapped);
              }

              const mappedRows = Array.from(byKey.values());

              try {
                const upserted = await upsertSyncedProducts(db, {
                  domainId: input.domainId,
                  dataSourceId: source.id,
                  currency: input.currency,
                  rows: mappedRows,
                });
                importedForSource += upserted;
              } catch (error) {
                throw new Error(
                  `saving products from ${table.name}: ${
                    error instanceof Error ? error.message : "upsert failed"
                  }`,
                );
              }
            }
          } finally {
            await driver.close();
          }

          if (mappedTables === 0) {
            results.push({
              label: source.label,
              imported: 0,
              error:
                "selected tables produced no importable products (they need name + price columns)",
            });
            continue;
          }

          // Deactivate this source's synced products missing from the run.
          if (seenKeys.size > 0) {
            const existing = await db
              .select({
                id: products.id,
                externalKey: products.externalKey,
                active: products.active,
              })
              .from(products)
              .where(
                and(
                  eq(products.dataSourceId, source.id),
                  eq(products.domainId, input.domainId),
                ),
              );
            const vanishedIds = existing
              .filter((product) => product.externalKey && !seenKeys.has(product.externalKey))
              .map((product) => product.id);
            if (vanishedIds.length > 0) {
              await db
                .update(products)
                .set({ active: false, availability: "No longer in source", updatedAt: new Date() })
                .where(inArray(products.id, vanishedIds));
              totalMarkedUnavailable += vanishedIds.length;
            }
          }

          totalUpserted += importedForSource;
          results.push({
            label: source.label,
            imported: importedForSource,
            error:
              skippedTables.length > 0
                ? `skipped tables (read errors): ${skippedTables.join(", ")}`
                : undefined,
          });
        } catch (error) {
          console.error(
            `[syncProducts] source ${source.label} failed:`,
            error,
          );
          results.push({
            label: source.label,
            imported: 0,
            error:
              error instanceof Error
                ? error.message.slice(0, 240)
                : "could not read source",
          });
        }
      }

      return { totalUpserted, markedUnavailable: totalMarkedUnavailable, sources: results };
    },

    /**
     * Order-only fetch: reads order tables from every data source attached
     * to the domain's agents and upserts them into the payments table.
     * Rows that vanish from the source are deactivated (status → "failed"),
     * never deleted.
     */
    syncOrders: async (
      input: { domainId: string },
      headers: Headers,
    ) => {
      await requireAgentAccess(input.domainId, null, headers, true);

      const sources = await db
        .select({
          id: dataSources.id,
          label: dataSources.label,
          credentialsEncrypted: dataSources.credentialsEncrypted,
        })
        .from(dataSources)
        .innerJoin(agents, eq(dataSources.agentId, agents.id))
        .where(eq(agents.domainId, input.domainId));

      const results: Array<{
        label: string;
        imported: number;
        error?: string;
      }> = [];
      let totalUpserted = 0;

      for (const source of sources) {
        const seenKeys = new Set<string>();
        const skippedTables: string[] = [];
        let importedForSource = 0;
        let mappedTables = 0;

        try {
          let connection: AnyConnection;
          try {
            connection = decryptJson<AnyConnection>(
              source.credentialsEncrypted,
            );
          } catch (error) {
            throw new Error(
              `decrypting credentials: ${
                error instanceof Error ? error.message : "unknown"
              }`,
            );
          }
          const driver = await createDriver(connection);
          try {
            // Only tables the user flagged for order sync are considered.
            const selected = await db
              .select({ tableName: dataSourceTables.tableName })
              .from(dataSourceTables)
              .where(
                and(
                  eq(dataSourceTables.dataSourceId, source.id),
                  eq(dataSourceTables.includeOrders, true),
                ),
              );
            if (selected.length === 0) {
              results.push({
                label: source.label,
                imported: 0,
                error: "no order tables selected",
              });
              continue;
            }
            const selectedNames = new Set(selected.map((sel) => sel.tableName));

            let tables: Awaited<ReturnType<typeof driver.listTables>>;
            try {
              tables = await driver.listTables();
            } catch (error) {
              throw new Error(
                `listing tables: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
            for (const table of tables) {
              if (!selectedNames.has(table.name)) continue;
              const mapping = mapOrderColumns(table.columns);
              if (!mapping) continue;
              mappedTables += 1;

              let rows: Record<string, unknown>[] = [];
              try {
                rows = await driver.sampleRows(
                  table.name,
                  CONTACT_IMPORT_LIMIT,
                );
              } catch (error) {
                console.error(
                  `[syncOrders] skipping table ${table.name}:`,
                  error,
                );
                skippedTables.push(table.name);
                continue;
              }
              // Dedupe by externalKey within the batch.
              const byKey = new Map<string, MappedOrder>();
              for (const row of rows) {
                const mapped = mapOrderRow({
                  row,
                  tableName: table.name,
                  mapping,
                });
                if (!mapped) continue;
                seenKeys.add(mapped.externalKey);
                byKey.set(mapped.externalKey, mapped);
              }

              const mappedRows = Array.from(byKey.values());

              try {
                const upserted = await upsertSyncedOrders(db, {
                  domainId: input.domainId,
                  dataSourceId: source.id,
                  rows: mappedRows,
                });
                importedForSource += upserted;
              } catch (error) {
                throw new Error(
                  `saving orders from ${table.name}: ${
                    error instanceof Error ? error.message : "upsert failed"
                  }`,
                );
              }
            }
          } finally {
            await driver.close();
          }

          if (mappedTables === 0) {
            results.push({
              label: source.label,
              imported: 0,
              error:
                "selected tables produced no importable orders (they need an amount column)",
            });
            continue;
          }

          totalUpserted += importedForSource;
          results.push({
            label: source.label,
            imported: importedForSource,
            error:
              skippedTables.length > 0
                ? `skipped tables (read errors): ${skippedTables.join(", ")}`
                : undefined,
          });
        } catch (error) {
          console.error(
            `[syncOrders] source ${source.label} failed:`,
            error,
          );
          results.push({
            label: source.label,
            imported: 0,
            error:
              error instanceof Error
                ? error.message.slice(0, 240)
                : "could not read source",
          });
        }
      }

      return { totalUpserted, sources: results };
    },

    /** Removes a data source; its tables and derived documents cascade. */
    remove: async (input: DeleteDataSourceInput, headers: Headers) => {
      const source = await requireSourceAccess(
        input.domainId,
        input.dataSourceId,
        headers,
      );
      await db.delete(dataSources).where(eq(dataSources.id, source.id));
      return { ok: true };
    },
  };
}

export type DataSourcesService = ReturnType<typeof createDataSourcesService>;
