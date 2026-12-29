import { Client } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";

import { db } from "@repo/database";
import { createChatMessageBroker } from "@repo/api/chat";

import { logger } from "./logger";

/**
 * Cross-instance wake-ups for SSE delta streams.
 *
 * `pg_notify` is cheap and works over the pooled HTTP connection; only LISTEN
 * needs a persistent connection, so it uses DATABASE_DIRECT_URL (Neon's
 * `-pooler` endpoint is PgBouncer transaction mode and cannot hold LISTEN).
 * Polling stays in place as the fallback: a missed notification only adds
 * latency, never loses a message.
 */
const CHANNEL = "chat_message";
const IDLE_CLOSE_MS = 60_000;

const registry = createChatMessageBroker();

let listener: Client | null = null;
let connecting: Promise<void> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let retryAfter = 0;

const CONNECT_RETRY_MS = 30_000;

function clearIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

async function connectListener(connectionString: string) {
  const client = new Client({ connectionString });

  client.on("notification", (message) => {
    if (message.channel === CHANNEL && message.payload) {
      registry.deliver(message.payload);
    }
  });
  client.on("error", (error) => {
    logger.error({ err: error }, "chat_broker_listener_failed");
    retryAfter = Date.now() + CONNECT_RETRY_MS;
    if (listener === client) listener = null;
  });

  await client.connect();
  await client.query(`LISTEN ${CHANNEL}`);
  listener = client;
  retryAfter = 0;
}

function ensureListener() {
  if (listener) return;
  if (connecting) return connecting;
  if (Date.now() < retryAfter) return;

  const connectionString = process.env.DATABASE_DIRECT_URL;
  if (!connectionString) return;

  connecting = connectListener(connectionString)
    .catch((error) => {
      retryAfter = Date.now() + CONNECT_RETRY_MS;
      logger.error({ err: error }, "chat_broker_connect_failed");
    })
    .finally(() => {
      connecting = null;
    });
  return connecting;
}

function scheduleIdleClose() {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (registry.size() > 0) return;

    const client = listener;
    listener = null;
    if (client) void client.end().catch(() => {});
  }, IDLE_CLOSE_MS);
  idleTimer.unref?.();
}

function subscribe(conversationId: string) {
  clearIdleTimer();
  const subscription = registry.subscribe(conversationId);
  void ensureListener();

  return {
    wait: subscription.wait,
    close: () => {
      subscription.close();
      if (registry.size() === 0) scheduleIdleClose();
    },
  };
}

function publish(conversationId: string) {
  void db
    .execute(sql`select pg_notify(${CHANNEL}, ${conversationId})`)
    .catch((error) => {
      logger.error({ err: error }, "chat_broker_publish_failed");
    });
}

const enabled =
  process.env.CHAT_SSE_BROKER === "1" &&
  Boolean(process.env.DATABASE_DIRECT_URL);

/** Null keeps the original polling-only path. */
export const chatMessageBroker = enabled ? { subscribe, publish } : null;
