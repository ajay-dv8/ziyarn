import { describe, expect, it } from "vitest";

import { parsePostgresConnectionUrl } from "@repo/api/datasources/connection-url";

describe("parsePostgresConnectionUrl", () => {
  it("parses a Neon connection string", () => {
    expect(
      parsePostgresConnectionUrl(
        "postgresql://neondb_owner:npg_secret@ep-cool-mountain-123456.us-east-2.aws.neon.tech/neondb?sslmode=require",
      ),
    ).toEqual({
      type: "postgres",
      host: "ep-cool-mountain-123456.us-east-2.aws.neon.tech",
      port: 5432,
      database: "neondb",
      username: "neondb_owner",
      password: "npg_secret",
    });
  });

  it("parses a Supabase pooler connection string", () => {
    expect(
      parsePostgresConnectionUrl(
        "postgresql://postgres.abcdefghijklmnop:p%40ss@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
      ),
    ).toEqual({
      type: "postgres",
      host: "aws-0-us-east-1.pooler.supabase.com",
      port: 6543,
      database: "postgres",
      username: "postgres.abcdefghijklmnop",
      password: "p@ss",
    });
  });

  it("accepts postgres:// and defaults the port", () => {
    expect(
      parsePostgresConnectionUrl("postgres://user:pass@db.example.com/mydb"),
    ).toMatchObject({ port: 5432, database: "mydb" });
  });

  it("strips brackets from an IPv6 host", () => {
    expect(
      parsePostgresConnectionUrl("postgresql://user:pass@[::1]:5432/mydb").host,
    ).toBe("::1");
  });

  it.each([
    ["mysql://user:pass@host/db", /postgres/i],
    ["postgresql://user@host/db", /password/i],
    ["postgresql://user:pass@host", /database/i],
    ["postgresql://user:pass@host:99999/db", /valid|port/i],
    ["not a url", /valid|postgres/i],
  ])("rejects %s", (url, message) => {
    expect(() => parsePostgresConnectionUrl(url)).toThrow(message);
  });
});
