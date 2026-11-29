import type { AnyConnection } from "@repo/api/datasources/drivers/types";

/**
 * Table-name patterns that usually hold data useful for customer-facing
 * answers (products, bookings, pricing, availability...). Matching tables
 * are pre-selected for sync; users can override the selection.
 */
const RELEVANT_PATTERNS: RegExp[] = [
  /products?/i,
  /items?/i,
  /inventory|stock/i,
  /catalog(ue)?|menu/i,
  /bookings?/i,
  /reservations?/i,
  /appointments?/i,
  /^rooms?$|room_types?/i,
  /availabilit(y|ies)|slots?/i,
  /schedul(e|es|ing)|calendars?/i,
  /prices?|pricing|rates?|tariffs?/i,
  /plans?|packages?|tiers?/i,
  /categories?|types$|departments?/i,
  /services?/i,
  /orders?|transactions?|purchases?/i,
  /invoices?|payments?/i,
  /reviews?|ratings?|testimonials?/i,
  /faqs?|questions?|answers?/i,
  /locations?|branches?|venues?/i,
];

/** Internal/system tables that never help end-customer answers. */
const IGNORED_PATTERNS: RegExp[] = [
  /^(pg_|sql_|information)/i,
  /^_?(system|internal|tmp|temp|debug|log|logs|migration|migrations)$/i,
  /^convex_/i,
  /^auth_|^session|^account$/i,
];

export function isRelevantTable(tableName: string): boolean {
  if (IGNORED_PATTERNS.some((pattern) => pattern.test(tableName))) return false;
  return RELEVANT_PATTERNS.some((pattern) => pattern.test(tableName));
}

export function connectionSummary(
  connection: AnyConnection,
): { host: string | null; databaseName: string | null } {
  switch (connection.type) {
    case "postgres":
    case "mysql":
      return {
        host: `${connection.host}:${connection.port}`,
        databaseName: connection.database,
      };
    case "mongodb": {
      let host: string | null = null;
      try {
        host =
          new URL(connection.uri.replace("mongodb+srv://", "https://")).host ??
          null;
      } catch {
        host = null;
      }
      return { host, databaseName: connection.database ?? null };
    }
    case "convex":
      return { host: connection.url || null, databaseName: null };
  }
}
