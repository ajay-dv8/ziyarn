import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  prepareAccountDeletion,
} from "@repo/api/workspaces/account-deletion";

type TableRows = unknown[] | unknown[][];

type Mutation = {
  kind: "insert" | "update";
  table: string;
  values: unknown;
};

/** Minimal drizzle stand-in: each table answers with its queued rows. */
function createFakeDb(results: Record<string, TableRows>) {
  const cursors = new Map<string, number>();
  const mutations: Mutation[] = [];

  const rowsFor = (table: unknown): unknown[] => {
    if (!table || typeof table !== "object") return [];
    const name = getTableName(table as never);
    const registered = results[name];
    if (!registered) return [];

    if (Array.isArray(registered[0])) {
      const queue = registered as unknown[][];
      const index = cursors.get(name) ?? 0;
      cursors.set(name, index + 1);
      return queue[index] ?? [];
    }

    return registered as unknown[];
  };

  const makeQuery = (rows: unknown[] = [], tableName = "") => {
    let current = rows;
    let currentTable = tableName;
    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then") {
            return (
              onFulfilled: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) => Promise.resolve(current).then(onFulfilled, onRejected);
          }
          if (
            prop === "from" ||
            prop === "update" ||
            prop === "insert" ||
            prop === "delete"
          ) {
            return (table: unknown) => {
              current = rowsFor(table);
              currentTable = getTableName(table as never);
              return proxy;
            };
          }
          if (prop === "values") {
            return (values: unknown) => {
              mutations.push({ kind: "insert", table: currentTable, values });
              return proxy;
            };
          }
          if (prop === "set") {
            return (values: unknown) => {
              mutations.push({ kind: "update", table: currentTable, values });
              return proxy;
            };
          }
          return () => proxy;
        },
      },
    );
    return proxy;
  };

  return {
    select: () => makeQuery(),
    update: (table: unknown) => makeQuery(rowsFor(table), getTableName(table as never)),
    insert: (table: unknown) => makeQuery(rowsFor(table), getTableName(table as never)),
    mutations,
  };
}

const USER_ID = "user-1";

describe("account deletion", () => {
  it("blocks deletion while the user owns a workspace", async () => {
    const db = createFakeDb({
      workspaces: [[{ name: "Acme Support" }]],
      subscriptions: [[]],
    });

    await expect(
      prepareAccountDeletion(db as never, USER_ID),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "ACCOUNT_DELETION_BLOCKED",
        message: expect.stringContaining("Transfer ownership of Acme Support"),
      }),
    );
  });

  it("blocks deletion while the subscription is active", async () => {
    const db = createFakeDb({
      workspaces: [[]],
      subscriptions: [[{ id: "subscription-1" }]],
    });

    await expect(
      prepareAccountDeletion(db as never, USER_ID),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "ACCOUNT_DELETION_BLOCKED",
        message: expect.stringContaining("Cancel your subscription"),
      }),
    );
  });

  it("allows deletion when the user owns nothing shared", async () => {
    const db = createFakeDb({
      workspaces: [[]],
      subscriptions: [[]],
      teams: [[]],
    });

    await expect(
      prepareAccountDeletion(db as never, USER_ID),
    ).resolves.toBeUndefined();
  });

  it("hands an owned team to the workspace owner", async () => {
    const db = createFakeDb({
      workspaces: [[]],
      subscriptions: [[]],
      teams: [[{ id: "team-1", workspaceId: "ws-1", ownerId: "owner-2" }]],
    });

    await expect(
      prepareAccountDeletion(db as never, USER_ID),
    ).resolves.toBeUndefined();

    expect(db.mutations).toContainEqual({
      kind: "insert",
      table: "team_members",
      values: [{ teamId: "team-1", userId: "owner-2", role: "owner" }],
    });
    expect(db.mutations).toContainEqual({
      kind: "update",
      table: "teams",
      values: { ownerId: "owner-2", updatedAt: expect.any(Date) },
    });

    const membershipInsert = db.mutations.findIndex(
      (mutation) => mutation.kind === "insert",
    );
    const ownershipUpdate = db.mutations.findIndex(
      (mutation) => mutation.kind === "update" && mutation.table === "teams",
    );
    expect(membershipInsert).toBeGreaterThanOrEqual(0);
    expect(membershipInsert).toBeLessThan(ownershipUpdate);
  });

  it("batches multiple teams into one membership insert and one update per owner", async () => {
    const db = createFakeDb({
      workspaces: [[]],
      subscriptions: [[]],
      teams: [
        [
          { id: "team-1", workspaceId: "ws-1", ownerId: "owner-2" },
          { id: "team-2", workspaceId: "ws-1", ownerId: "owner-2" },
          { id: "team-3", workspaceId: "ws-2", ownerId: "owner-3" },
        ],
      ],
    });

    await expect(
      prepareAccountDeletion(db as never, USER_ID),
    ).resolves.toBeUndefined();

    const inserts = db.mutations.filter(
      (mutation) => mutation.kind === "insert",
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.values).toHaveLength(3);

    const teamUpdates = db.mutations.filter(
      (mutation) => mutation.kind === "update" && mutation.table === "teams",
    );
    expect(teamUpdates).toHaveLength(2);
  });
});
