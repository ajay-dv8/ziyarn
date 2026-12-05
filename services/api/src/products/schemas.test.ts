import { describe, expect, it } from "vitest";

import { productBulkSchema } from "@repo/api/products/schemas";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const PRODUCT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PRODUCT_ID = "33333333-3333-4333-8333-333333333333";

describe("productBulkSchema", () => {
  it("accepts an empty selection", () => {
    expect(
      productBulkSchema.parse({
        domainId: DOMAIN_ID,
        ids: [],
        action: "delete",
      }),
    ).toEqual({ domainId: DOMAIN_ID, ids: [], action: "delete" });
  });

  it("dedupes ids", () => {
    const parsed = productBulkSchema.parse({
      domainId: DOMAIN_ID,
      ids: [PRODUCT_ID, PRODUCT_ID, OTHER_PRODUCT_ID],
      action: "activate",
    });

    expect(parsed.ids).toEqual([PRODUCT_ID, OTHER_PRODUCT_ID]);
  });

  it("rejects more than 500 ids", () => {
    expect(
      productBulkSchema.safeParse({
        domainId: DOMAIN_ID,
        ids: Array.from({ length: 501 }, () => PRODUCT_ID),
        action: "deactivate",
      }).success,
    ).toBe(false);
  });

  it("rejects an unknown action", () => {
    expect(
      productBulkSchema.safeParse({
        domainId: DOMAIN_ID,
        ids: [PRODUCT_ID],
        action: "archive",
      }).success,
    ).toBe(false);
  });
});
