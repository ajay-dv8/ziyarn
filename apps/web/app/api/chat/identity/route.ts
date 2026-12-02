import {
  IdentityServiceError,
  issueIdentityInputSchema,
} from "@repo/api/identity";

import { identityService } from "@/services/identity-service";
import { logger } from "@/services/chat-service";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" };

function errorResponse(status: number, code: string, message: string) {
  return Response.json(
    { error: { code, message } },
    { status, headers: NO_STORE },
  );
}

/**
 * POST /api/chat/identity — host-server-only exchange of a per-domain identity
 * key for a short-lived customer pass. No CORS: browsers must never call this.
 */
export async function POST(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return errorResponse(
      401,
      "INVALID_IDENTITY_KEY",
      "Missing identity key",
    );
  }
  const rawKey = authorization.slice("Bearer ".length).trim();
  if (!rawKey) {
    return errorResponse(
      401,
      "INVALID_IDENTITY_KEY",
      "Missing identity key",
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, "INVALID_BODY", "Invalid body");
  }
  const parsed = issueIdentityInputSchema.safeParse(body);
  if (!parsed.success) {
    return errorResponse(400, "INVALID_BODY", "Invalid body");
  }

  try {
    const result = await identityService.issuePass(rawKey, parsed.data);
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof IdentityServiceError) {
      return errorResponse(error.status, error.code, error.message);
    }
    logger.error({ err: error }, "identity_issue_failed");
    return errorResponse(500, "INTERNAL_ERROR", "Something went wrong");
  }
}
