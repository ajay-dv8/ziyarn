import { createIdentityService } from "@repo/api/identity";

import { db } from "@repo/database";

import { identityRateLimiter } from "../lib/rate-limit-db";

export const identityService = createIdentityService({
  db,
  rateLimiter: identityRateLimiter,
});
