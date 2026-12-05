import { z } from "zod";

import {
  WIDGET_VARIANT_IDS,
  type WidgetVariantId,
} from "@repo/api/domains/widget-variants";
import {
  CHAT_TRIGGER_IDS,
  type ChatTriggerId,
  chatTriggerConfigSchema,
} from "@repo/api/domains/chat-triggers";
import { domainLocationsSchema } from "@repo/api/domains/locations";

export type { Plan } from "@repo/api/plans";

const businessTypeEnum = z.enum([
  "education",
  "health",
  "ecommerce",
  "hospitality",
  "food",
  "finance",
  "energy",
]);

export { businessTypeEnum };

/**
 * Built from the registry so a new widget needs no schema edit. Unknown values
 * are rejected at the API boundary rather than silently stored — the runtime
 * fallback in widget.js exists for hand-written embed snippets, not for this.
 *
 * z.enum() needs a non-empty tuple, which a plain `.map()` cannot infer, hence
 * the cast. It is a tuple of the registry's own ids, not a hand-written list —
 * the registry stays the single source of truth.
 */
const widgetVariantEnum = z.enum(
  WIDGET_VARIANT_IDS as [WidgetVariantId, ...WidgetVariantId[]],
);

export { widgetVariantEnum };

/**
 * Same doctrine as the widget variant: built from the registry, unknown values
 * rejected at the boundary. The runtime's fail-open resolve exists for hand-edited
 * rows, not for the update API.
 */
const chatTriggerEnum = z.enum(
  CHAT_TRIGGER_IDS as [ChatTriggerId, ...ChatTriggerId[]],
);

export { chatTriggerEnum, chatTriggerConfigSchema };

export const domainNameSchema = z
  .string()
  .trim()
  .min(1, "Domain name is required")
  .max(100, "Domain name must be at most 100 characters");

export const domainSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/,
    "Slug must be 3-63 characters, lowercase letters, digits or hyphens",
  );

export const domainIdSchema = z.object({
  id: z.string().uuid("Invalid domain id"),
});

export const endUserIdSchema = z.string().uuid("Invalid end user id");

export const domainLogoUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    (value) =>
      /^https?:\/\/\S+$/i.test(value) || /^\/api\/logos\/\S+$/.test(value),
    "Logo must be an http(s) URL or a local upload path",
  );

export const createDomainSchema = z.object({
  name: domainNameSchema,
  slug: domainSlugSchema,
  logoUrl: domainLogoUrlSchema.optional().nullable(),
  businessType: businessTypeEnum.optional(),
  widgetVariant: widgetVariantEnum.optional(),
});

export const updateDomainSchema = z
  .object({
    name: domainNameSchema.optional(),
    slug: domainSlugSchema.optional(),
    logoUrl: domainLogoUrlSchema.nullable().optional(),
    businessType: businessTypeEnum.nullable().optional(),
    widgetVariant: widgetVariantEnum.optional(),
    chatTrigger: chatTriggerEnum.optional(),
    chatTriggerConfig: chatTriggerConfigSchema.optional(),
    locations: domainLocationsSchema.optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.slug !== undefined ||
      data.logoUrl !== undefined ||
      data.businessType !== undefined ||
      data.widgetVariant !== undefined ||
      data.chatTrigger !== undefined ||
      data.chatTriggerConfig !== undefined ||
      data.locations !== undefined,
    { message: "Nothing to update" },
  );

export type CreateDomainInput = z.infer<typeof createDomainSchema>;
export type UpdateDomainInput = z.infer<typeof updateDomainSchema>;
export type DomainIdInput = z.infer<typeof domainIdSchema>;
