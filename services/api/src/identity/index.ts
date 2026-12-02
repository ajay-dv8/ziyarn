export {
  IDENTITY_KEY_PREFIX,
  IDENTITY_KEY_PREFIX_LENGTH,
  IDENTITY_PASS_TTL_SECONDS,
  IdentityConfigError,
  generateIdentityKey,
  hashIdentityKey,
  signIdentityPass,
  verifyIdentityPass,
  type GeneratedIdentityKey,
  type IdentityPassClaims,
  type IdentityPassResult,
} from "@repo/api/identity/token";

export {
  issueIdentityInputSchema,
  type IssueIdentityInput,
} from "@repo/api/identity/schemas";

export {
  IdentityServiceError,
  createIdentityService,
  type IdentityService,
} from "@repo/api/identity/server";
