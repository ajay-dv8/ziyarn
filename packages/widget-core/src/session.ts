import { CHAT_PATH } from "@repo/routes";
import { createStore, newVisitorId } from "@repo/widget-core/store";
import { createTransport, type Transport } from "@repo/widget-core/transport";
import type {
  AgentConfig,
  DeltaEvent,
  HistoryMessage,
  HistoryResponse,
  StreamEvent,
} from "@repo/widget-core/types";

/**
 * A conversation: who is talking, what has been said, and the two streams the
 * chat runs on.
 *
 * This owns every decision that is *not* about pixels — when to send, when to
 * stop, when to reconnect, which id to persist. A shell only listens to the
 * callbacks, which is why the same session can serve the custom element, the
 * React package and, later, a native client.
 */

/** The server forgot the conversation; a fresh one is worth one retry. */
export class StaleConversationError extends Error {}

export interface SessionConfig {
  /** API origin, e.g. "https://app.ziyarn.com", or "" for same-origin. */
  apiBase: string;
  /** The domain's embed secret. */
  secret: string;
  slug: string;
  /** Short-lived customer pass from the host site. Memory only. */
  identityToken?: string | null;
}

export interface SendHandlers {
  onDelta(delta: string): void;
  onTool(name: string, args?: Record<string, unknown>): void;
  onEscalate(): void;
  onDone(conversationId: string | null, escalated?: boolean): void;
  onError(message: string, code?: string): void;
  /** Called for every event, including ones the shell has no bubble for. */
  onTick?(): void;
  /** The server goes quiet for this long mid-reply: give up on this turn. */
  inactivityTimeoutMs?: number;
}

export interface OwnerReply {
  id?: string;
  sender?: string;
  content?: string | null;
  createdAt?: string | null;
}

export interface Session {
  readonly visitorId: string;
  readonly conversationId: string | null;
  readonly streaming: boolean;
  /** The agent's config — header, placeholders, and a live secret check. */
  loadConfig(): Promise<AgentConfig>;
  /** The saved conversation, or null when there is none. */
  loadHistory(): Promise<HistoryResponse | null>;
  /** Starts listening for a human teammate's replies. Idempotent. */
  listenForOwnerReplies(handlers: { onMessage(message: OwnerReply): void }): void;
  stopListening(): void;
  /** Sends a message and streams the reply. Resolves when the turn is over. */
  send(text: string, handlers: SendHandlers): Promise<void>;
  /** Aborts the turn in flight, if any. */
  stop(): void;
  /** Switches between anonymous and identified mode; a token refresh keeps the chat. */
  setIdentityToken(token: string | null): void;
}

const DEFAULT_INACTIVITY_MS = 90_000;
const OWNER_REPLY_RETRY_MS = 2_500;
// The server uses gte(since), so the last message is redelivered on each
// reconnect. Dedupe it and pace reconnects at the poll interval instead of
// reconnecting immediately.
const OWNER_REPLY_RECONNECT_MS = 500;

export function createSession(config: SessionConfig): Session {
  let identityToken = config.identityToken ?? null;
  const transport: Transport = createTransport({
    apiBase: config.apiBase,
    secret: config.secret,
    identityToken,
  });
  const store = createStore(config.slug);

  const visitorId = store.load("visitor") ?? newVisitorId();
  store.save("visitor", visitorId);

  // An identified session must never resume the browser's anonymous
  // conversation; the server owns the open conversation for this customer.
  let conversationId: string | null = identityToken
    ? null
    : store.load("conversation");
  /** Newest message seen; the delta stream asks for anything after it. */
  let lastMessageAt: Date | null = null;
  let streaming = false;
  let abort: AbortController | null = null;

  let listening = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let ownerHandlers: { onMessage(message: OwnerReply): void } | null = null;
  const seenOwnerMessages = new Set<string>();

  const ownerMessageKey = (message: OwnerReply) =>
    message.id
      ? `id:${message.id}`
      : `${message.createdAt ?? ""}:${message.content ?? ""}`;

  const rememberTime = (value?: string | null, startListening = true) => {
    if (!value) return;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) return;
    // The cursor must only move forward. The server's "done" time is no
    // longer used: message timestamps come from the database.
    if (!lastMessageAt || parsed > lastMessageAt.getTime()) {
      lastMessageAt = new Date(parsed);
    }
    if (startListening) maybeListen();
  };

  const rememberNewest = (messages: HistoryMessage[]) => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const createdAt = messages[index]?.createdAt;
      if (createdAt) {
        rememberTime(createdAt);
        return;
      }
    }
  };

  function schedule(delay: number) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (ownerHandlers) listen(ownerHandlers);
    }, delay);
  }

  /** Starts the owner stream as soon as the id and cursor are both ready. */
  function maybeListen() {
    if (ownerHandlers && !listening && conversationId && lastMessageAt) {
      listen(ownerHandlers);
    }
  }

  /**
   * Long-polls for a human reply. The server holds the stream open for ~8s and
   * then closes, so a short reconnect is the loop. Errors back off, because a
   * down server would otherwise be polled twice a second forever.
   */
  function listen(handlers: { onMessage(message: OwnerReply): void }) {
    // Keep the handler even when the conversation is not ready yet. Callers
    // used to lose the listener entirely when this ran before history loaded.
    ownerHandlers = handlers;
    if (listening || !conversationId || !lastMessageAt) return;
    listening = true;

    const path =
      `${CHAT_PATH}?conversationId=${encodeURIComponent(conversationId)}` +
      `&since=${encodeURIComponent(lastMessageAt.toISOString())}&stream=1`;

    transport
      .streamGet(path)
      .then((source) =>
        transport
          .readEvents<DeltaEvent>(source, (event) => {
            if (!listening) return;
            if (event.type === "message" && event.message) {
              const key = ownerMessageKey(event.message);
              if (seenOwnerMessages.has(key)) {
                rememberTime(event.message.createdAt);
                return;
              }
              seenOwnerMessages.add(key);
              handlers.onMessage(event.message);
              rememberTime(event.message.createdAt);
              return;
            }
            listening = false;
            if (event.type === "done") rememberTime(event.cursor, false);
            schedule(
              event.type === "error"
                ? OWNER_REPLY_RETRY_MS
                : OWNER_REPLY_RECONNECT_MS,
            );
          })
          .finally(() => {
            // A proxy can close the stream without a done frame. Reconnect
            // instead of leaving `listening` stuck true forever.
            if (listening) {
              listening = false;
              schedule(OWNER_REPLY_RECONNECT_MS);
            }
          }),
      )
      .catch(() => {
        listening = false;
        schedule(OWNER_REPLY_RETRY_MS);
      });
  }

  async function postMessage(
    text: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    try {
      return await transport.stream(
        CHAT_PATH,
        {
          message: text,
          visitorId,
          conversationId: conversationId ?? undefined,
        },
        signal,
      );
    } catch (error) {
      if (error instanceof Error && error.name === "StaleConversation") {
        throw new StaleConversationError(error.message);
      }
      throw error;
    }
  }

  async function runTurn(
    text: string,
    handlers: SendHandlers,
    onTick: () => void,
  ): Promise<void> {
    const source = await postMessage(text, abort!.signal);

    await transport.readEvents<StreamEvent>(source, (event) => {
      onTick();
      handlers.onTick?.();

      if (event.type === "text") {
        handlers.onDelta(event.delta);
        return;
      }
      if (event.type === "tool") {
        handlers.onTool(event.name, event.args);
        return;
      }
      if (event.type === "escalate") {
        handlers.onEscalate();
        return;
      }
      if (event.type === "error") {
        // The AI failed, but the visitor message was persisted. Starting the
        // owner stream from it lets a human answer without a refresh.
        rememberTime(event.cursor);
        handlers.onError(event.message ?? "Something went wrong", event.code);
        return;
      }
      // done
      if (event.conversationId) {
        conversationId = event.conversationId;
        if (!identityToken) store.save("conversation", event.conversationId);
      }
      // The server sends the database timestamp of the message it just saved.
      // Falling back to the browser clock would reintroduce cursor skew.
      rememberTime(event.cursor);
      maybeListen();
      handlers.onDone(event.conversationId ?? conversationId, event.escalated);
    });
  }

  return {
    get visitorId() {
      return visitorId;
    },
    get conversationId() {
      return conversationId;
    },
    get streaming() {
      return streaming;
    },

    async loadConfig() {
      return transport.json<AgentConfig>(CHAT_PATH);
    },

    async loadHistory() {
      const path = identityToken
        ? `${CHAT_PATH}?history=1`
        : conversationId
          ? `${CHAT_PATH}?conversationId=${encodeURIComponent(conversationId)}`
          : null;
      if (!path) return null;

      const history = await transport.json<HistoryResponse>(path);
      if (identityToken) {
        conversationId = history.conversation?.id ?? null;
      }
      for (const message of history.messages ?? []) {
        if (message.sender === "owner" || message.sender === "agent") {
          seenOwnerMessages.add(ownerMessageKey(message));
        }
      }
      rememberNewest(history.messages ?? []);
      maybeListen();
      return history;
    },

    listenForOwnerReplies(handlers) {
      listen(handlers);
    },

    stopListening() {
      listening = false;
      ownerHandlers = null;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },

    async send(text, handlers) {
      if (streaming) return;
      streaming = true;
      abort = new AbortController();

      // The server holds a stream open for up to 90s; if nothing arrives for
      // that long the turn is over whatever the socket says.
      const inactivityMs =
        handlers.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_MS;
      let inactivity: ReturnType<typeof setTimeout> | null = null;
      const resetInactivity = () => {
        if (inactivity) clearTimeout(inactivity);
        inactivity = setTimeout(() => {
          abort?.abort();
          handlers.onError("Response timed out. Please try again.");
        }, inactivityMs);
      };
      resetInactivity();

      try {
        await runTurn(text, handlers, resetInactivity);
      } catch (error) {
        if (error instanceof StaleConversationError) {
          // Start a fresh conversation and try once more.
          conversationId = null;
          lastMessageAt = null;
          seenOwnerMessages.clear();
          if (!identityToken) store.save("conversation", "");
          resetInactivity();
          await runTurn(text, handlers, resetInactivity);
        } else if (!abort?.signal.aborted) {
          handlers.onError(
            error instanceof Error ? error.message : "Something went wrong",
          );
        }
      } finally {
        if (inactivity) clearTimeout(inactivity);
        streaming = false;
        abort = null;
      }
    },

    setIdentityToken(nextToken) {
      const normalized = nextToken || null;
      const wasIdentified = Boolean(identityToken);
      const isIdentified = Boolean(normalized);
      identityToken = normalized;
      transport.setIdentityToken(normalized);
      if (wasIdentified === isIdentified) return;

      // Login/logout is a different customer: drop the old conversation and
      // any stream still running for it. A token refresh (same mode) keeps the
      // chat, so hosts can refresh without tearing the widget down.
      abort?.abort();
      conversationId = isIdentified ? null : store.load("conversation");
      lastMessageAt = null;
      seenOwnerMessages.clear();
      listening = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },

    stop() {
      abort?.abort();
    },
  };
}
