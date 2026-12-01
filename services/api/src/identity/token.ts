import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { z } from "zod";

export const IDENTITY_KEY_PREFIX = "zy_id_";
export const IDENTITY_KEY_PREFIX_LENGTH = 14;
export const IDENTITY_PASS_TTL_SECONDS = 30 * 60;

const identityPassClaimsSchema = z.object({
  v: z.literal(1),
  domainId: z.uuid(),
  endUserId: z.uuid(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});

export type IdentityPassClaims = z.infer<typeof identityPassClaimsSchema>;

export type IdentityPassResult =
  | { ok: true; claims: IdentityPassClaims }
  | { ok: false; reason: "expired" | "invalid" };

export class IdentityConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityConfigError";
  }
}

export type GeneratedIdentityKey = {
  /** Show this to the owner once. Never store it. */
  raw: string;
  /** Store this in domains.identity_key_hash. */
  hash: string;
  /** Safe display value. */
  prefix: string;
};

function base64UrlEncode(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function safeEqual(userValue: Buffer, expectedValue: Buffer): boolean {
  return (
    userValue.length === expectedValue.length &&
    timingSafeEqual(userValue, expectedValue)
  );
}

function getIdentityTokenSecret(): string {
  const secret = process.env.IDENTITY_TOKEN_SECRET;
  if (!secret || secret.length < 32) {
    throw new IdentityConfigError(
      "IDENTITY_TOKEN_SECRET must be set to at least 32 characters",
    );
  }
  return secret;
}

export function hashIdentityKey(rawKey: string): string {
  return createHash("sha256").update(rawKey).digest("hex");
}

export function generateIdentityKey(): GeneratedIdentityKey {
  const raw = `${IDENTITY_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    raw,
    hash: hashIdentityKey(raw),
    prefix: raw.slice(0, IDENTITY_KEY_PREFIX_LENGTH),
  };
}

export function signIdentityPass(input: {
  domainId: string;
  endUserId: string;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  const issuedAt = Math.floor(now / 1000);
  const claims: IdentityPassClaims = {
    v: 1,
    domainId: input.domainId,
    endUserId: input.endUserId,
    iat: issuedAt,
    exp: issuedAt + IDENTITY_PASS_TTL_SECONDS,
  };
  const encoded = base64UrlEncode(JSON.stringify(claims));
  const signature = createHmac("sha256", getIdentityTokenSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifyIdentityPass(
  token: string,
  options: { now?: number; expectedDomainId?: string } = {},
): IdentityPassResult {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "invalid" };
  }

  const [encoded, signature] = parts;
  const expectedSignature = createHmac("sha256", getIdentityTokenSecret())
    .update(encoded)
    .digest("base64url");

  if (!safeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
    return { ok: false, reason: "invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8"));
  } catch {
    return { ok: false, reason: "invalid" };
  }

  const result = identityPassClaimsSchema.safeParse(parsed);
  if (!result.success) return { ok: false, reason: "invalid" };

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (result.data.exp <= nowSeconds) return { ok: false, reason: "expired" };

  if (
    options.expectedDomainId !== undefined &&
    result.data.domainId !== options.expectedDomainId
  ) {
    return { ok: false, reason: "invalid" };
  }

  return { ok: true, claims: result.data };
}
