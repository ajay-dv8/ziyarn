import { eq } from "drizzle-orm";

import type { Database } from "@repo/database";
import { domains, endUsers } from "@repo/database/schema";

import {
  IDENTITY_PASS_TTL_SECONDS,
  hashIdentityKey,
  signIdentityPass,
} from "@repo/api/identity/token";
import {
  issueIdentityInputSchema,
  type IssueIdentityInput,
} from "@repo/api/identity/schemas";
import {
  planAllowsIdentifiedChat,
  planSchema,
} from "@repo/api/plans";

export class IdentityServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "IdentityServiceError";
  }
}

type IdentityRateLimiter = {
  check: (key: string) => boolean | Promise<boolean>;
};

export type IdentityService = ReturnType<typeof createIdentityService>;

export function createIdentityService(deps: {
  db: Database;
  rateLimiter: IdentityRateLimiter;
}) {
  const { db, rateLimiter } = deps;

  const resolveDomainByIdentityKey = async (rawKey: string) => {
    const [domain] = await db
      .select()
      .from(domains)
      .where(eq(domains.identityKeyHash, hashIdentityKey(rawKey)))
      .limit(1);
    return domain ?? null;
  };

  return {
    resolveDomainByIdentityKey,

    async issuePass(
      rawKey: string,
      input: IssueIdentityInput,
    ): Promise<{ token: string; expiresAt: string }> {
      const body = issueIdentityInputSchema.parse(input);
      const domain = await resolveDomainByIdentityKey(rawKey);
      if (!domain) {
        throw new IdentityServiceError(
          401,
          "INVALID_IDENTITY_KEY",
          "Invalid identity key",
        );
      }

      if (
        !domain.identifiedChatEnabled ||
        !planAllowsIdentifiedChat(planSchema.parse(domain.plan))
      ) {
        throw new IdentityServiceError(
          403,
          "IDENTIFIED_CHAT_DISABLED",
          "Signed-in customer chat is not enabled for this domain",
        );
      }

      const rateAllowed = await rateLimiter.check(`identity:${domain.id}`);
      if (!rateAllowed) {
        throw new IdentityServiceError(
          429,
          "RATE_LIMITED",
          "Too many identity requests, slow down a bit",
        );
      }

      const now = Date.now();
      const [endUser] = await db
        .insert(endUsers)
        .values({
          domainId: domain.id,
          externalId: body.externalId,
          email: body.email ?? null,
          name: body.name ?? null,
          lastSeenAt: new Date(now),
        })
        .onConflictDoUpdate({
          target: [endUsers.domainId, endUsers.externalId],
          set: {
            lastSeenAt: new Date(now),
            // Keep an existing email/name when this request omits it.
            ...(body.email !== undefined ? { email: body.email } : {}),
            ...(body.name !== undefined ? { name: body.name } : {}),
          },
        })
        .returning({ id: endUsers.id });

      if (!endUser) {
        throw new IdentityServiceError(
          500,
          "INTERNAL_ERROR",
          "Failed to create the customer identity",
        );
      }

      const token = signIdentityPass({
        domainId: domain.id,
        endUserId: endUser.id,
        now,
      });

      return {
        token,
        expiresAt: new Date(
          (Math.floor(now / 1000) + IDENTITY_PASS_TTL_SECONDS) * 1000,
        ).toISOString(),
      };
    },
  };
}
