import type { RowDataPacket } from "mysql2/promise";

import type {
  DbDriver,
  IntrospectedTable,
  MysqlConnection,
} from "@repo/api/datasources/drivers/types";

const quoteIdent = (identifier: string) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(identifier)) {
    throw new Error(`Invalid table name: ${identifier}`);
  }
  return "`" + identifier + "`";
};

const batchIntrospectionEnabled = () =>
  process.env.DATASOURCES_BATCH_INTROSPECTION !== "0";

/** One round trip for every table's exact count. */
export function buildMysqlCountQuery(tableNames: string[]): string | null {
  if (tableNames.length === 0) return null;
  return tableNames
    .map(
      (tableName) =>
        `SELECT '${tableName}' AS table_name, count(*) AS n FROM ${quoteIdent(tableName)}`,
    )
    .join("\nUNION ALL\n");
}

/** Columns arrive ordered by table, then ordinal position. */
export function groupMysqlColumnsByTable(
  rows: { table_name: string; column_name: string; data_type: string }[],
): Map<string, IntrospectedTable["columns"]> {
  const byTable = new Map<string, IntrospectedTable["columns"]>();
  for (const row of rows) {
    const columns = byTable.get(row.table_name) ?? [];
    columns.push({ name: row.column_name, type: row.data_type });
    byTable.set(row.table_name, columns);
  }
  return byTable;
}

export async function createMysqlDriver(
  connection: MysqlConnection,
): Promise<DbDriver> {
  const mysql = await import("mysql2/promise");
  const conn = await mysql.createConnection({
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.username,
    password: connection.password,
    connectTimeout: 10_000,
    ssl: { rejectUnauthorized: false },
  });

  const listTablesLegacy = async (): Promise<IntrospectedTable[]> => {
    const [tables] = await conn.query<RowDataPacket[]>(
      `SELECT table_name AS table_name FROM information_schema.tables
       WHERE table_schema = ? AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [connection.database],
    );
    const result: IntrospectedTable[] = [];
    for (const row of tables) {
      const tableName = String(row.table_name);
      const [columns] = await conn.query<RowDataPacket[]>(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = ? AND table_name = ?
         ORDER BY ordinal_position`,
        [connection.database, tableName],
      );
      let rowCount: number | null = null;
      try {
        const [counted] = await conn.query<RowDataPacket[]>(
          `SELECT count(*) AS n FROM ${quoteIdent(tableName)}`,
        );
        rowCount = Number((counted[0] as { n: number } | undefined)?.n ?? 0);
      } catch {
        rowCount = null;
      }
      result.push({
        name: tableName,
        columns: columns.map((col) => ({
          name: String(col.column_name),
          type: String(col.data_type),
        })),
        rowCount,
      });
    }
    return result;
  };

  const listTablesBatched = async (): Promise<IntrospectedTable[]> => {
    const [tables] = await conn.query<RowDataPacket[]>(
      `SELECT table_name AS table_name FROM information_schema.tables
       WHERE table_schema = ? AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [connection.database],
    );
    const tableNames = tables.map((row) => String(row.table_name));
    if (tableNames.length === 0) return [];

    const [columns] = await conn.query<RowDataPacket[]>(
      `SELECT table_name, column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = ?
       ORDER BY table_name, ordinal_position`,
      [connection.database],
    );
    const columnsByTable = groupMysqlColumnsByTable(
      columns.map((row) => ({
        table_name: String(row.table_name),
        column_name: String(row.column_name),
        data_type: String(row.data_type),
      })),
    );

    const countQuery = buildMysqlCountQuery(tableNames);
    const counted: RowDataPacket[] = countQuery
      ? (await conn.query<RowDataPacket[]>(countQuery))[0]
      : [];
    const countByTable = new Map(
      counted.map((row) => [String(row.table_name), Number(row.n)]),
    );

    return tableNames.map((tableName) => ({
      name: tableName,
      columns: columnsByTable.get(tableName) ?? [],
      rowCount: countByTable.get(tableName) ?? null,
    }));
  };

  return {
    async testConnection() {
      await conn.ping();
    },

    async listTables(): Promise<IntrospectedTable[]> {
      if (!batchIntrospectionEnabled()) return listTablesLegacy();
      try {
        return await listTablesBatched();
      } catch {
        // A batched query can fail as a whole where the legacy loop degraded
        // per table; fall back rather than reporting no tables.
        return listTablesLegacy();
      }
    },

    async sampleRows(tableName, limit) {
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM ${quoteIdent(tableName)} LIMIT ${Math.min(limit, 50)}`,
      );
      return rows as Record<string, unknown>[];
    },

    async queryRows(tableName, opts) {
      const safeLimit = Math.min(opts.limit, 200);
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM ${quoteIdent(tableName)} LIMIT ${safeLimit} OFFSET ${Math.max(opts.offset, 0)}`,
      );
      return rows as Record<string, unknown>[];
    },

    async close() {
      await conn.end().catch(() => undefined);
    },
  };
}
