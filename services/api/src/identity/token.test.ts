import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  IDENTITY_PASS_TTL_SECONDS,
  IdentityConfigError,
  generateIdentityKey,
  hashIdentityKey,
  signIdentityPass,
  verifyIdentityPass,
} from "@repo/api/identity";

const TEST_SECRET = "identity-test-secret-0123456789abcdef";

beforeEach(() => {
  vi.stubEnv("IDENTITY_TOKEN_SECRET", TEST_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function decodePayload(token: string): Record<string, unknown> {
  const [encoded] = token.split(".");
  return JSON.parse(Buffer.from(encoded ?? "", "base64url").toString("utf-8"));
}

describe("identity keys", () => {
  it("generates a prefixed key and a deterministic hash", () => {
    const first = generateIdentityKey();
    const second = generateIdentityKey();

    expect(first.raw.startsWith("zy_id_")).toBe(true);
    expect(first.prefix).toBe(first.raw.slice(0, 14));
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.hash).toBe(hashIdentityKey(first.raw));
    expect(second.raw).not.toBe(first.raw);
    expect(second.hash).not.toBe(first.hash);
  });

  it("keeps the raw key out of the pass", () => {
    const key = generateIdentityKey();
    const token = signIdentityPass({
      domainId: randomUUID(),
      endUserId: randomUUID(),
    });

    expect(token).not.toContain(key.raw);
    expect(decodePayload(token)).not.toHaveProperty("identityKey");
  });
});

describe("identity passes", () => {
  it("signs and verifies the expected claims", () => {
    const domainId = randomUUID();
    const endUserId = randomUUID();
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const token = signIdentityPass({ domainId, endUserId, now });
    const result = verifyIdentityPass(token, { now, expectedDomainId: domainId });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.claims).toMatchObject({
      v: 1,
      domainId,
      endUserId,
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + IDENTITY_PASS_TTL_SECONDS,
    });
  });

  it("rejects a tampered payload", () => {
    const token = signIdentityPass({
      domainId: randomUUID(),
      endUserId: randomUUID(),
    });
    const [encoded, signature] = token.split(".");
    const payload = decodePayload(token);
    payload.endUserId = randomUUID();
    const tampered = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;

    expect(encoded).toBeTruthy();
    expect(verifyIdentityPass(tampered).ok).toBe(false);
  });

  it("rejects a tampered signature", () => {
    const token = signIdentityPass({
      domainId: randomUUID(),
      endUserId: randomUUID(),
    });
    const [encoded, signature] = token.split(".");
    const tamperedSignature = `${signature?.startsWith("a") ? "b" : "a"}${signature?.slice(1)}`;

    expect(verifyIdentityPass(`${encoded}.${tamperedSignature}`).ok).toBe(false);
  });

  it("rejects an expired pass", () => {
    const token = signIdentityPass({
      domainId: randomUUID(),
      endUserId: randomUUID(),
      now: Date.now() - (IDENTITY_PASS_TTL_SECONDS + 1) * 1000,
    });

    expect(verifyIdentityPass(token)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a pass signed with another secret", () => {
    const token = signIdentityPass({
      domainId: randomUUID(),
      endUserId: randomUUID(),
    });
    vi.stubEnv("IDENTITY_TOKEN_SECRET", "another-secret-0123456789abcdefg");

    expect(verifyIdentityPass(token)).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects a pass issued for another domain", () => {
    const domainId = randomUUID();
    const token = signIdentityPass({
      domainId,
      endUserId: randomUUID(),
    });

    expect(verifyIdentityPass(token, { expectedDomainId: randomUUID() })).toEqual(
      { ok: false, reason: "invalid" },
    );
    expect(verifyIdentityPass(token, { expectedDomainId: domainId }).ok).toBe(
      true,
    );
  });

  it("rejects malformed tokens", () => {
    expect(verifyIdentityPass("")).toEqual({ ok: false, reason: "invalid" });
    expect(verifyIdentityPass("not-a-token")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(verifyIdentityPass("a.b")).toEqual({ ok: false, reason: "invalid" });
  });

  it("fails lazily when the secret is missing", () => {
    vi.stubEnv("IDENTITY_TOKEN_SECRET", "");

    expect(() =>
      signIdentityPass({
        domainId: randomUUID(),
        endUserId: randomUUID(),
      }),
    ).toThrow(IdentityConfigError);
  });
});
