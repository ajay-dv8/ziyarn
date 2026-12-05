import { describe, expect, it } from "vitest"

import {
  buildMysqlCountQuery,
  groupMysqlColumnsByTable,
} from "@repo/api/datasources/drivers/mysql"
import {
  buildPostgresCountQuery,
  groupColumnsByTable,
} from "@repo/api/datasources/drivers/postgres"

describe("batched datasource introspection", () => {
  it("counts every postgres table in one statement", () => {
    const query = buildPostgresCountQuery(["users", "orders"])

    expect(query?.match(/UNION ALL/g)).toHaveLength(1)
    expect(query).toContain(`FROM "users"`)
    expect(query).toContain(`FROM "orders"`)
    expect(buildPostgresCountQuery([])).toBeNull()
  })

  it("counts every mysql table in one statement", () => {
    const query = buildMysqlCountQuery(["users", "orders"])

    expect(query?.match(/UNION ALL/g)).toHaveLength(1)
    expect(query).toContain("FROM `users`")
    expect(query).toContain("FROM `orders`")
    expect(buildMysqlCountQuery([])).toBeNull()
  })

  it("refuses identifiers that could escape the count query", () => {
    expect(() => buildPostgresCountQuery(['users"; DROP TABLE x; --'])).toThrow(
      "Invalid table name",
    )
    expect(() => buildMysqlCountQuery(["users`; DROP TABLE x; --"])).toThrow(
      "Invalid table name",
    )
  })

  it("groups columns by table in ordinal order", () => {
    const rows = [
      { table_name: "orders", column_name: "id", data_type: "uuid" },
      { table_name: "orders", column_name: "total", data_type: "integer" },
      { table_name: "users", column_name: "id", data_type: "uuid" },
    ]

    expect(groupColumnsByTable(rows)).toEqual(
      new Map([
        [
          "orders",
          [
            { name: "id", type: "uuid" },
            { name: "total", type: "integer" },
          ],
        ],
        ["users", [{ name: "id", type: "uuid" }]],
      ]),
    )
    expect(groupMysqlColumnsByTable(rows)).toEqual(groupColumnsByTable(rows))
  })
})
