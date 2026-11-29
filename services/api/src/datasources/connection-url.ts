import type { PostgresConnection } from "@repo/api/datasources/drivers/types";

const POSTGRES_PROTOCOLS = new Set(["postgres:", "postgresql:"]);

/**
 * Turns a provider connection string into the connection shape the pg driver
 * uses. Neon and Supabase both hand users a URI, so the raw string never needs
 * to be stored or split by hand.
 */
export function parsePostgresConnectionUrl(
  rawUrl: string,
): PostgresConnection {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(
      "Use a valid postgres:// or postgresql:// connection string.",
    );
  }

  if (!POSTGRES_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      "Use a postgres:// or postgresql:// connection string.",
    );
  }

  // URL keeps IPv6 brackets; pg expects the bare address.
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) {
    throw new Error("Connection string is missing a host.");
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Connection string has an invalid port.");
  }

  const database = decode(
    parsed.pathname.replace(/^\/+|\/+$/g, ""),
    "database name",
  );
  if (!database) {
    throw new Error("Connection string is missing a database name.");
  }

  const username = decode(parsed.username, "username");
  if (!username) {
    throw new Error("Connection string is missing a username.");
  }

  const password = decode(parsed.password, "password");
  if (!password) {
    throw new Error("Connection string is missing a password.");
  }

  return { type: "postgres", host, port, database, username, password };
}

function decode(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`Connection string has an invalid ${label}.`);
  }
}
