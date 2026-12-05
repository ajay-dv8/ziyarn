import { z } from "zod";

import { CURRENCY_CODES, DEFAULT_CURRENCY } from "@repo/money";
import { isProductPageUrl } from "@repo/api/products/url";

export const productCurrencySchema = z.enum(CURRENCY_CODES);
const productImageUrlSchema = z.url().max(2_000);
const productPageUrlSchema = z
  .string()
  .trim()
  .max(2_000)
  .refine(isProductPageUrl, "Enter a valid http(s) product page URL");

export const createProductSchema = z.object({
  domainId: z.string().uuid(),
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional(),
  imageUrl: productImageUrlSchema.optional(),
  productUrl: productPageUrlSchema.nullable().optional(),
  priceCents: z.number().int().min(0).max(100_000_000),
  currency: productCurrencySchema.default(DEFAULT_CURRENCY),
});

export const updateProductSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).nullable().optional(),
  imageUrl: productImageUrlSchema.nullable().optional(),
  productUrl: productPageUrlSchema.nullable().optional(),
  priceCents: z.number().int().min(0).max(100_000_000).optional(),
  currency: productCurrencySchema.optional(),
  active: z.boolean().optional(),
});

export const productIdSchema = z.object({
  productId: z.string().uuid(),
});

export const listProductsSchema = z.object({
  domainId: z.string().uuid(),
});

/** One bulk request for delete/activate/deactivate, capped and deduped. */
export const productBulkSchema = z.object({
  domainId: z.string().uuid(),
  ids: z
    .array(z.string().uuid())
    .max(500)
    .transform((ids) => [...new Set(ids)]),
  action: z.enum(["delete", "activate", "deactivate"]),
});

export type CreateProductInput = z.infer<typeof createProductSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
export type ProductIdInput = z.infer<typeof productIdSchema>;
export type ListProductsInput = z.infer<typeof listProductsSchema>;
export type ProductBulkInput = z.infer<typeof productBulkSchema>;
export type ProductCurrency = z.infer<typeof productCurrencySchema>;
