import { z } from "zod";

export const issueIdentityInputSchema = z.object({
  externalId: z
    .string()
    .trim()
    .min(1, "externalId is required")
    .max(128, "externalId must be at most 128 characters"),
  email: z.string().trim().email("Invalid email address").max(320).optional(),
  name: z.string().trim().max(200).optional(),
});

export type IssueIdentityInput = z.infer<typeof issueIdentityInputSchema>;
