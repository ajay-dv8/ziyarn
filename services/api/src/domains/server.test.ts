import { getTableName } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import { PlanLimitError } from "@repo/api/plans";
import { hashIdentityKey } from "@repo/api/identity/token";

import {
  createDomainsService,
  embedConfigForDomain,
} from "@repo/api/domains/server";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-1";

function createFakeDb(options: {
  domain?: Record<string, unknown>;
  role?: string;
}) {
  const state: {
    set?: Record<string, unknown>;
  } = {};

  const db = {
    select() {
      return {
        from(table: unknown) {
          const tableName = getTableName(table as never);
          if (tableName === "domains") {
            return {
              leftJoin: () => ({
                where: () => ({
                  limit: async () =>
                    options.domain
                      ? [
                          {
                            domain: options.domain,
                            role:
                              options.role === undefined
                                ? "owner"
                                : options.role,
                          },
                        ]
                      : [],
                }),
              }),
              where: () => ({
                limit: async () =>
                  options.domain ? [options.domain] : [],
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
    update() {
      return {
        set(values: Record<string, unknown>) {
          state.set = values;
          return {
            where() {
              return Object.assign(Promise.resolve(undefined), {
                returning: async () => [
                  {
                    keyPrefix: state.set?.identityKeyPrefix ?? null,
                    keyCreatedAt: state.set?.identityKeyCreatedAt ?? null,
                  },
                ],
              });
            },
          };
        },
      };
    },
  };

  return { db, state };
}

function domain(overrides: Record<string, unknown> = {}) {
  return {
    id: DOMAIN_ID,
    workspaceId: "workspace-1",
    plan: "pro",
    identifiedChatEnabled: false,
    identityKeyHash: null,
    identityKeyPrefix: null,
    identityKeyCreatedAt: null,
    ...overrides,
  };
}

function serviceFor(
  options: { domain?: Record<string, unknown>; role?: string } = {},
) {
  const { db, state } = createFakeDb(options);
  const service = createDomainsService({
    db: db as never,
    getSession: vi.fn(async () => ({ user: { id: USER_ID } })),
  });
  return { service, state };
}

describe("embedConfigForDomain", () => {
  const embedDomain = {
    slug: "demo",
    embedSecret: "embed-secret",
    plan: "pro",
    widgetVariant: "glow",
  } as const;

  it("builds the snippet from an already-loaded domain", () => {
    expect(embedConfigForDomain(embedDomain, "https://app.ziyarn.com")).toEqual({
      slug: "demo",
      widgetUrl: "https://app.ziyarn.com/widget.js",
      secret: "embed-secret",
      variant: "glow",
    });
  });

  it("clamps a downgraded plan to an allowed variant", () => {
    expect(
      embedConfigForDomain(
        { ...embedDomain, plan: "free" },
        "https://app.ziyarn.com",
      ).variant,
    ).toBe("classic");
  });

  it("normalises a retired variant", () => {
    expect(
      embedConfigForDomain(
        { ...embedDomain, widgetVariant: "hologram" },
        "https://app.ziyarn.com",
      ).variant,
    ).toBe("classic");
  });
});

describe("identity settings", () => {
  it("reports effective state and management rights", async () => {
    const { service } = serviceFor({
      domain: domain({ identifiedChatEnabled: true, plan: "free" }),
      role: "member",
    });

    await expect(
      service.getIdentitySettings(DOMAIN_ID, new Headers()),
    ).resolves.toEqual({
      enabled: true,
      effectiveEnabled: false,
      planAllows: false,
      hasKey: false,
      keyPrefix: null,
      keyCreatedAt: null,
      canManage: false,
    });
  });

  it("lets an admin enable and mints a key that is not stored raw", async () => {
    const { service, state } = serviceFor({ domain: domain(), role: "admin" });

    const result = await service.setIdentifiedChatEnabled(
      DOMAIN_ID,
      true,
      new Headers(),
    );

    expect(result.enabled).toBe(true);
    if (!("key" in result) || !result.key) throw new Error("expected a key");
    expect(result.key).toMatch(/^zy_id_/);
    expect(state.set).toMatchObject({
      identifiedChatEnabled: true,
      identityKeyHash: hashIdentityKey(result.key),
    });
    expect(state.set?.identityKeyHash).not.toBe(result.key);
    expect(state.set?.identityKeyPrefix).toBe(result.keyPrefix);
  });

  it("does not mint a second key when one already exists", async () => {
    const { service, state } = serviceFor({
      domain: domain({
        identityKeyHash: "a".repeat(64),
        identityKeyPrefix: "zy_id_existing",
      }),
      role: "owner",
    });

    const result = await service.setIdentifiedChatEnabled(
      DOMAIN_ID,
      true,
      new Headers(),
    );

    expect("key" in result).toBe(false);
    expect(state.set).not.toHaveProperty("identityKeyHash");
  });

  it("disables without deleting the key or data", async () => {
    const { service, state } = serviceFor({
      domain: domain({
        identifiedChatEnabled: true,
        identityKeyHash: "a".repeat(64),
        identityKeyPrefix: "zy_id_existing",
      }),
      role: "owner",
    });

    await service.setIdentifiedChatEnabled(DOMAIN_ID, false, new Headers());

    expect(state.set).toEqual({
      identifiedChatEnabled: false,
      updatedAt: expect.any(Date),
    });
  });

  it("refuses enablement on a plan without the feature", async () => {
    const { service } = serviceFor({
      domain: domain({ plan: "standard" }),
      role: "owner",
    });

    await expect(
      service.setIdentifiedChatEnabled(DOMAIN_ID, true, new Headers()),
    ).rejects.toBeInstanceOf(PlanLimitError);
  });

  it("refuses members and viewers", async () => {
    for (const role of ["member", "viewer"]) {
      const { service } = serviceFor({ domain: domain(), role });
      await expect(
        service.setIdentifiedChatEnabled(DOMAIN_ID, true, new Headers()),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
      await expect(
        service.rotateIdentityKey(DOMAIN_ID, new Headers()),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
  });

  it("rotates to a new key and returns it once", async () => {
    const { service, state } = serviceFor({
      domain: domain({
        identityKeyHash: "a".repeat(64),
        identityKeyPrefix: "zy_id_old",
      }),
      role: "admin",
    });

    const result = await service.rotateIdentityKey(DOMAIN_ID, new Headers());

    expect(result.key).toMatch(/^zy_id_/);
    expect(result.prefix).toBe(result.key.slice(0, 14));
    expect(state.set).toMatchObject({
      identityKeyHash: hashIdentityKey(result.key),
      identityKeyPrefix: result.prefix,
      identityKeyCreatedAt: expect.any(Date),
    });
  });
});
