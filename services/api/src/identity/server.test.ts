import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  IdentityServiceError,
  createIdentityService,
  issueIdentityInputSchema,
} from "@repo/api/identity";
import { verifyIdentityPass } from "@repo/api/identity/token";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const END_USER_ID = "22222222-2222-4222-8222-222222222222";
const TEST_SECRET = "identity-test-secret-0123456789abcdef";

beforeEach(() => {
  vi.stubEnv("IDENTITY_TOKEN_SECRET", TEST_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function createFakeDb(options: {
  domain?: Record<string, unknown> | null;
  endUserId?: string;
}) {
  const state: {
    values?: Record<string, unknown>;
    conflict?: Record<string, unknown>;
  } = {};

  const db = {
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit: async () =>
                  options.domain ? [options.domain] : [],
              };
            },
          };
        },
      };
    },
    insert() {
      return {
        values(values: Record<string, unknown>) {
          state.values = values;
          return {
            onConflictDoUpdate(conflict: Record<string, unknown>) {
              state.conflict = conflict;
              return {
                returning: async () => [
                  { id: options.endUserId ?? END_USER_ID },
                ],
              };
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
    plan: "pro",
    identifiedChatEnabled: true,
    ...overrides,
  };
}

function serviceWith(
  db: unknown,
  rateAllowed = true,
  onRateKey?: (key: string) => void,
) {
  return createIdentityService({
    db: db as never,
    rateLimiter: {
      check(key: string) {
        onRateKey?.(key);
        return rateAllowed;
      },
    },
  });
}

describe("issueIdentityInputSchema", () => {
  it("requires a stable external id and accepts optional profile fields", () => {
    expect(
      issueIdentityInputSchema.safeParse({
        externalId: " host-user-123 ",
        email: "customer@example.com",
        name: "Ama",
      }).success,
    ).toBe(true);
    expect(issueIdentityInputSchema.safeParse({ externalId: " " }).success).toBe(
      false,
    );
    expect(
      issueIdentityInputSchema.safeParse({
        externalId: "host-user-123",
        email: "not-an-email",
      }).success,
    ).toBe(false);
  });
});

describe("issueIdentityPass", () => {
  it("issues a domain-bound pass for an enabled domain", async () => {
    const { db, state } = createFakeDb({ domain: domain() });
    const rateKeys: string[] = [];
    const service = serviceWith(db, true, (key) => rateKeys.push(key));

    const result = await service.issuePass("zy_id_test", {
      externalId: "host-user-123",
      email: "customer@example.com",
      name: "Ama",
    });

    expect(rateKeys).toEqual([`identity:${DOMAIN_ID}`]);
    expect(state.values).toMatchObject({
      domainId: DOMAIN_ID,
      externalId: "host-user-123",
      email: "customer@example.com",
      name: "Ama",
    });
    expect(state.conflict?.target).toEqual([
      expect.anything(),
      expect.anything(),
    ]);
    expect(result.token).not.toContain("zy_id_test");
    expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());

    const verified = verifyIdentityPass(result.token, {
      expectedDomainId: DOMAIN_ID,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.claims.endUserId).toBe(END_USER_ID);
      expect(verified.claims).not.toHaveProperty("email");
    }
  });

  it("preserves an existing email when a later request omits it", async () => {
    const { db, state } = createFakeDb({ domain: domain() });
    const service = serviceWith(db);

    await service.issuePass("zy_id_test", {
      externalId: "host-user-123",
      email: "customer@example.com",
    });
    await service.issuePass("zy_id_test", {
      externalId: "host-user-123",
    });

    const set = state.conflict?.set as Record<string, unknown>;
    expect(set).toHaveProperty("lastSeenAt");
    expect(set).not.toHaveProperty("email");
    expect(set).not.toHaveProperty("name");
  });

  it("rejects an unknown key without revealing whether a domain exists", async () => {
    const { db } = createFakeDb({ domain: null });
    const service = serviceWith(db);

    await expect(
      service.issuePass("zy_id_wrong", { externalId: "host-user-123" }),
    ).rejects.toMatchObject({
      status: 401,
      code: "INVALID_IDENTITY_KEY",
      message: "Invalid identity key",
    });
    await expect(
      service.issuePass("zy_id_wrong", { externalId: "host-user-123" }),
    ).rejects.toBeInstanceOf(IdentityServiceError);
  });

  it("rejects a disabled domain", async () => {
    const { db } = createFakeDb({
      domain: domain({ identifiedChatEnabled: false }),
    });

    await expect(
      serviceWith(db).issuePass("zy_id_test", {
        externalId: "host-user-123",
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "IDENTIFIED_CHAT_DISABLED",
    });
  });

  it("rejects a plan that no longer includes the feature", async () => {
    for (const plan of ["free", "standard"]) {
      const { db } = createFakeDb({ domain: domain({ plan }) });
      await expect(
        serviceWith(db).issuePass("zy_id_test", {
          externalId: "host-user-123",
        }),
      ).rejects.toMatchObject({
        status: 403,
        code: "IDENTIFIED_CHAT_DISABLED",
      });
    }
  });

  it("rate-limits a leaked key before creating an end user", async () => {
    const { db, state } = createFakeDb({ domain: domain() });

    await expect(
      serviceWith(db, false).issuePass("zy_id_test", {
        externalId: "host-user-123",
      }),
    ).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(state.values).toBeUndefined();
  });
});
