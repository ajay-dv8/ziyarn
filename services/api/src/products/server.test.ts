import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

import { createProductsService } from "@repo/api/products/server";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const PRODUCT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PRODUCT_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "user-1";

function createFakeDb(options: { role?: string } = {}) {
  const state: {
    deleted: number;
    updated: number;
    deleteWhere?: unknown;
    updateWhere?: unknown;
    updateSet?: Record<string, unknown>;
  } = { deleted: 0, updated: 0 };

  const db = {
    select() {
      return {
        from(table: unknown) {
          if (getTableName(table as never) === "domains") {
            return {
              leftJoin: () => ({
                where: () => ({
                  limit: async () => [
                    {
                      domain: {
                        id: DOMAIN_ID,
                        workspaceId: "workspace-1",
                        plan: "pro",
                      },
                      role:
                        options.role === undefined
                          ? "owner"
                          : options.role,
                    },
                  ],
                }),
              }),
              where: () => ({
                limit: async () => [
                  {
                    id: DOMAIN_ID,
                    workspaceId: "workspace-1",
                    plan: "pro",
                  },
                ],
              }),
            };
          }
          return {
            where() {
              return {
                limit: async () => [{ role: options.role ?? "owner" }],
              };
            },
          };
        },
      };
    },
    delete() {
      state.deleted += 1;
      return {
        where(where: unknown) {
          state.deleteWhere = where;
          return {
            returning: async () => [
              { id: PRODUCT_ID },
              { id: OTHER_PRODUCT_ID },
            ],
          };
        },
      };
    },
    update() {
      state.updated += 1;
      return {
        set(values: Record<string, unknown>) {
          state.updateSet = values;
          return {
            where(where: unknown) {
              state.updateWhere = where;
              return {
                returning: async () => [{ id: PRODUCT_ID }],
              };
            },
          };
        },
      };
    },
  };

  return { db, state };
}

function serviceFor(options: { role?: string } = {}) {
  const { db, state } = createFakeDb(options);
  const service = createProductsService({
    db: db as never,
    getSession: vi.fn(async () => ({ user: { id: USER_ID } })),
  });
  return { service, state };
}

function queryOf(where: unknown) {
  return new PgDialect().sqlToQuery(where as never);
}

describe("bulk product actions", () => {
  it("does not query for an empty selection", async () => {
    const { service, state } = serviceFor();

    await expect(
      service.deleteMany({ domainId: DOMAIN_ID, ids: [] }, new Headers()),
    ).resolves.toEqual({ removed: 0 });
    await expect(
      service.setActiveMany(
        { domainId: DOMAIN_ID, ids: [], active: false },
        new Headers(),
      ),
    ).resolves.toEqual({ updated: 0 });

    expect(state.deleted).toBe(0);
    expect(state.updated).toBe(0);
  });

  it("deletes only ids in the selected domain", async () => {
    const { service, state } = serviceFor();

    await expect(
      service.deleteMany(
        { domainId: DOMAIN_ID, ids: [PRODUCT_ID, OTHER_PRODUCT_ID] },
        new Headers(),
      ),
    ).resolves.toEqual({ removed: 2 });

    const query = queryOf(state.deleteWhere);
    expect(query.sql).toContain('"products"."domain_id" = $1');
    expect(query.sql).toContain('"products"."id" in ($2, $3)');
    expect(query.params).toEqual([DOMAIN_ID, PRODUCT_ID, OTHER_PRODUCT_ID]);
  });

  it("updates active only for ids in the selected domain", async () => {
    const { service, state } = serviceFor();

    await expect(
      service.setActiveMany(
        { domainId: DOMAIN_ID, ids: [PRODUCT_ID], active: false },
        new Headers(),
      ),
    ).resolves.toEqual({ updated: 1 });

    expect(state.updateSet).toMatchObject({ active: false });
    const query = queryOf(state.updateWhere);
    expect(query.sql).toContain('"products"."domain_id" = $1');
    expect(query.params[0]).toBe(DOMAIN_ID);
  });

  it("refuses viewers", async () => {
    const { service, state } = serviceFor({ role: "viewer" });

    await expect(
      service.deleteMany(
        { domainId: DOMAIN_ID, ids: [PRODUCT_ID] },
        new Headers(),
      ),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    expect(state.deleted).toBe(0);
  });
});
