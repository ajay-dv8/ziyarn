import { describe, expect, it, vi } from "vitest";

import { createDomainsService } from "@repo/api/domains/server";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const END_USER_ID = "22222222-2222-4222-8222-222222222222";

function createFakeDb(options: {
  role?: string;
  endUserExists?: boolean;
} = {}) {
  const calls = { deletes: 0, updates: 0 };
  let updateValues: Record<string, unknown> | undefined;
  const exists = options.endUserExists ?? true;

  const db = {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({
            limit: async () => [
              { domain: { id: DOMAIN_ID }, role: options.role ?? "owner" },
            ],
          }),
        }),
      }),
    }),
    delete: () => {
      calls.deletes += 1;
      return {
        where: () => ({
          returning: async () => (exists ? [{ id: END_USER_ID }] : []),
        }),
      };
    },
    update: () => {
      calls.updates += 1;
      return {
        set: (values: Record<string, unknown>) => {
          updateValues = values;
          return {
            where: () => ({
              returning: async () => (exists ? [{ id: END_USER_ID }] : []),
            }),
          };
        },
      };
    },
  };

  return { db, calls, updateValues: () => updateValues };
}

function serviceWith(options: Parameters<typeof createFakeDb>[0] = {}) {
  const fake = createFakeDb(options);
  const service = createDomainsService({
    db: fake.db as never,
    getSession: vi.fn(async () => ({ user: { id: "user-1" } })),
  });
  return { service, ...fake };
}

describe("end-user deletion", () => {
  it("hard-deletes an end user for an owner", async () => {
    const { service, calls } = serviceWith();

    await expect(
      service.deleteEndUser(DOMAIN_ID, END_USER_ID, new Headers()),
    ).resolves.toEqual({ deleted: true });
    expect(calls.deletes).toBe(1);
  });

  it("refuses a member", async () => {
    const { service, calls } = serviceWith({ role: "member" });

    await expect(
      service.deleteEndUser(DOMAIN_ID, END_USER_ID, new Headers()),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(calls.deletes).toBe(0);
  });

  it("reports a missing end user", async () => {
    const { service } = serviceWith({ endUserExists: false });

    await expect(
      service.deleteEndUser(DOMAIN_ID, END_USER_ID, new Headers()),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("rejects a malformed id before touching the database", async () => {
    const { service, calls } = serviceWith();

    await expect(
      service.deleteEndUser(DOMAIN_ID, "not-a-uuid", new Headers()),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_INPUT" });
    expect(calls.deletes).toBe(0);
  });
});

describe("end-user anonymisation", () => {
  it("clears identity fields and rotates the external id", async () => {
    const { service, updateValues } = serviceWith();

    await expect(
      service.anonymiseEndUser(DOMAIN_ID, END_USER_ID, new Headers()),
    ).resolves.toEqual({ anonymised: true });

    const values = updateValues();
    expect(values?.email).toBeNull();
    expect(values?.name).toBeNull();
    expect(values?.externalId).toMatch(/^anon_/);
  });

  it("refuses a viewer", async () => {
    const { service, calls } = serviceWith({ role: "viewer" });

    await expect(
      service.anonymiseEndUser(DOMAIN_ID, END_USER_ID, new Headers()),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(calls.updates).toBe(0);
  });
});
