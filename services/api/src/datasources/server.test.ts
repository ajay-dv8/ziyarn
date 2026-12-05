import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

import {
  createDataSourcesService,
  upsertSyncedOrders,
} from "@repo/api/datasources/server";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const DATA_SOURCE_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "user-1";

function createFakeDb(options: {
  sources?: Array<Record<string, unknown>>;
  tables?: Array<Record<string, unknown>>;
  source?: Record<string, unknown>;
}) {
  const state = {
    tableQueries: 0,
    statements: [] as unknown[],
  };

  const db = {
    select() {
      return {
        from(table: unknown) {
          const tableName = getTableName(table as never);

          if (tableName === "domains") {
            return {
              leftJoin: () => ({
                where: () => ({
                  limit: async () => [
                    {
                      domain: { id: DOMAIN_ID, workspaceId: "workspace-1" },
                      role: "owner",
                    },
                  ],
                }),
              }),
            };
          }

          if (tableName === "agents") {
            return {
              where: () => ({
                limit: async () => [{ id: AGENT_ID }],
              }),
            };
          }

          if (tableName === "data_sources") {
            if (options.source) {
              return {
                innerJoin: () => ({
                  where: () => ({
                    limit: async () => [
                      {
                        data_sources: options.source,
                        agents: { id: AGENT_ID },
                      },
                    ],
                  }),
                }),
              };
            }
            return {
              where: () => Promise.resolve(options.sources ?? []),
            };
          }

          if (tableName === "data_source_tables") {
            state.tableQueries += 1;
            return {
              where: () => Promise.resolve(options.tables ?? []),
            };
          }

          return { where: () => Promise.resolve([]) };
        },
      };
    },
    execute: async (statement: unknown) => {
      state.statements.push(statement);
      return [];
    },
  };

  return { db, state };
}

function serviceFor(options: {
  sources?: Array<Record<string, unknown>>;
  tables?: Array<Record<string, unknown>>;
  source?: Record<string, unknown>;
}) {
  const { db, state } = createFakeDb(options);
  const service = createDataSourcesService({
    db: db as never,
    getSession: vi.fn(async () => ({ user: { id: USER_ID } })),
    resolveEmbedder: vi.fn() as never,
  });
  return { service, state };
}

describe("data source list", () => {
  it("loads tables for every source in one query and groups them", async () => {
    const { service, state } = serviceFor({
      sources: [
        {
          id: "source-1",
          agentId: AGENT_ID,
          label: "One",
          credentialsEncrypted: "secret-1",
        },
        {
          id: "source-2",
          agentId: AGENT_ID,
          label: "Two",
          credentialsEncrypted: "secret-2",
        },
      ],
      tables: [
        {
          dataSourceId: "source-1",
          id: "table-1",
          tableName: "products",
          columnsJson: [
            { name: "name", type: "text" },
            { name: "price", type: "numeric" },
          ],
          rowCount: 5,
          relevant: true,
          included: true,
          includeProducts: true,
        },
        {
          dataSourceId: "source-1",
          id: "table-2",
          tableName: "leads",
          columnsJson: [],
          rowCount: 3,
          relevant: true,
          included: false,
          includeProducts: false,
        },
        {
          dataSourceId: "source-2",
          id: "table-3",
          tableName: "orders",
          columnsJson: [{ name: "total", type: "numeric" }],
          rowCount: 7,
          relevant: true,
          included: true,
          includeProducts: false,
        },
      ],
    });

    const result = await service.list(
      { domainId: DOMAIN_ID, agentId: AGENT_ID },
      new Headers(),
    );

    expect(state.tableQueries).toBe(1);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: "source-1",
      credentialsEncrypted: undefined,
      tables: [
        { id: "table-1", productEligible: true },
        { id: "table-2", productEligible: false },
      ],
    });
    expect(result[1]).toMatchObject({
      id: "source-2",
      credentialsEncrypted: undefined,
      tables: [{ id: "table-3", productEligible: false }],
    });
    expect(result[0]?.tables[0]).not.toHaveProperty("dataSourceId");
  });

  it("does not query tables when there are no sources", async () => {
    const { service, state } = serviceFor({ sources: [], tables: [] });

    await expect(
      service.list(
        { domainId: DOMAIN_ID, agentId: AGENT_ID },
        new Headers(),
      ),
    ).resolves.toEqual([]);
    expect(state.tableQueries).toBe(0);
  });
});

describe("data source table selection", () => {
  it("persists every selection in one statement and merges duplicates", async () => {
    const { service, state } = serviceFor({
      source: { id: DATA_SOURCE_ID, agentId: AGENT_ID, label: "One" },
    });

    await service.updateTables(
      {
        domainId: DOMAIN_ID,
        dataSourceId: DATA_SOURCE_ID,
        selections: [
          { tableName: "orders", included: true, includeOrders: true },
          { tableName: "leads", included: true },
          { tableName: "orders", included: false },
        ],
      },
      new Headers(),
    );

    expect(state.statements).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(state.statements[0] as never);
    expect(query.sql).toContain("jsonb_to_recordset");

    const jsonParam = query.params.find(
      (param) => typeof param === "string" && param.startsWith("["),
    );
    expect(JSON.parse(jsonParam as string)).toEqual([
      {
        table_name: "orders",
        included: false,
        include_products: null,
        include_orders: true,
      },
      {
        table_name: "leads",
        included: true,
        include_products: null,
        include_orders: null,
      },
    ]);
    expect(query.params).toContain(DATA_SOURCE_ID);
  });
});

describe("synced order upsert", () => {
  it("dedupes by external key and inserts once", async () => {
    let inserts = 0;
    let values: Array<Record<string, unknown>> | undefined;
    const db = {
      insert: () => ({
        values: (nextValues: Array<Record<string, unknown>>) => {
          inserts += 1;
          values = nextValues;
          return { onConflictDoUpdate: async () => {} };
        },
      }),
    };

    const result = await upsertSyncedOrders(db as never, {
      domainId: DOMAIN_ID,
      dataSourceId: DATA_SOURCE_ID,
      rows: [
        {
          externalKey: "order-1",
          email: "first@example.com",
          description: "first",
          amountMinor: 100,
          currency: "ghs",
          status: "pending",
          createdAt: null,
        },
        {
          externalKey: "order-1",
          email: "last@example.com",
          description: "last",
          amountMinor: 200,
          currency: "ghs",
          status: "paid",
          createdAt: null,
        },
      ],
    });

    expect(result).toBe(2);
    expect(inserts).toBe(1);
    expect(values).toHaveLength(1);
    expect(values?.[0]).toMatchObject({
      externalKey: "order-1",
      email: "last@example.com",
      amountMinor: 200,
      status: "paid",
    });
  });

  it("does nothing for an empty batch", async () => {
    let inserts = 0;
    const db = {
      insert: () => {
        inserts += 1;
        return {};
      },
    };

    await expect(
      upsertSyncedOrders(db as never, {
        domainId: DOMAIN_ID,
        dataSourceId: DATA_SOURCE_ID,
        rows: [],
      }),
    ).resolves.toBe(0);
    expect(inserts).toBe(0);
  });
});
