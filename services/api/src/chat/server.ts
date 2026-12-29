import { and, count, desc, eq, gt, gte, inArray, ne, sql } from "drizzle-orm";

import type { Database } from "@repo/database";
import {
  agents,
  conversations,
  domainAgentDefaults,
  domains,
  endUsers,
  messages,
  products,
  bookingSettings,
  workspaceMembers,
  workspaces,
  user as authUser,
} from "@repo/database/schema";
import { isAiModelUnavailableError, type AgentToolName } from "@repo/ai";
import { currencyCode, formatDecimal } from "@repo/money";
import {
  absoluteUrl,
  APP_ROUTES,
} from "@repo/routes";
import {
  escalationNotificationTemplate,
} from "@repo/api/email/templates";
import { sendTransactional } from "@repo/api/email/server";
import {
  markConversationNotificationsRead,
  notifyConversationEscalatedMany,
} from "@repo/api/notifications/server";
import {
  clampWidgetVariantForPlan,
  getPlanLimits,
  PlanLimitError,
  planAllowsIdentifiedChat,
  planSchema,
} from "@repo/api/plans";
import {
  resolveChatTrigger,
  resolveChatTriggerConfig,
} from "@repo/api/domains/chat-triggers";
import {
  sendMessageSchema,
  type SendMessageInput,
} from "@repo/api/chat/schemas";
import type { ChatMessageSubscription } from "@repo/api/chat/broker";
import type { PortalService } from "@repo/api/portal/server";
import type { ReadKnowledgeService } from "@repo/api/knowledge/read-server";
import { isProductPageUrl } from "@repo/api/products/url";
import {
  findWorkspaceRole,
  roleCanEditDomainData,
} from "@repo/api/workspaces/access";
import { createToolExecutor } from "@repo/api/chat/tool-executor";
import {
  getBusinessTypeConfig,
  type BusinessType,
} from "@repo/api/domains/business-types";
import {
  domainLocationsPrompt,
  resolveDomainLocations,
} from "@repo/api/domains/locations";
import { verifyIdentityPass } from "@repo/api/identity/token";

import { appendMessageSchema } from "@repo/api/chat/schemas";

export class ConversationServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConversationServiceError";
  }
}

const notFound = () =>
  new ConversationServiceError(404, "NOT_FOUND", "Conversation not found");

const openConversationConflict = () =>
  new ConversationServiceError(
    409,
    "OPEN_CONVERSATION_EXISTS",
    "This customer already has an open conversation",
  );

/** Postgres unique_violation, including errors wrapped by the Neon driver. */
export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ((error as { code?: unknown }).code === "23505") return true;
  return isUniqueViolation((error as { cause?: unknown }).cause);
}

export type ChatIdentityResolution =
  | { kind: "anonymous" }
  | { kind: "identified"; endUser: { id: string } }
  | { kind: "error"; response: Response };

/**
 * Resolves an optional customer pass. No Authorization header means anonymous.
 * A present header is always checked, so a caller cannot downgrade to
 * anonymous access by sending a broken pass.
 */
export async function resolveChatIdentity(
  chatService: ChatService,
  request: Request,
  domain: { id: string; plan: string; identifiedChatEnabled: boolean },
): Promise<ChatIdentityResolution> {
  const header = request.headers.get("authorization");
  if (!header) return { kind: "anonymous" };

  if (!header.startsWith("Bearer ")) {
    return {
      kind: "error",
      response: jsonError(
        401,
        "INVALID_IDENTITY_TOKEN",
        "Invalid identity token",
      ),
    };
  }

  const result = verifyIdentityPass(header.slice("Bearer ".length).trim(), {
    expectedDomainId: domain.id,
  });
  if (!result.ok) {
    if (result.reason === "expired") {
      return {
        kind: "error",
        response: jsonError(
          401,
          "IDENTITY_EXPIRED",
          "Your sign-in has expired; sign in again",
        ),
      };
    }
    return {
      kind: "error",
      response: jsonError(
        401,
        "INVALID_IDENTITY_TOKEN",
        "Invalid identity token",
      ),
    };
  }

  if (
    !domain.identifiedChatEnabled ||
    !planAllowsIdentifiedChat(planSchema.parse(domain.plan))
  ) {
    return {
      kind: "error",
      response: jsonError(
        403,
        "IDENTIFIED_CHAT_DISABLED",
        "Signed-in customer chat is not enabled for this domain",
      ),
    };
  }

  const endUser = await chatService.getEndUser(
    result.claims.endUserId,
    domain.id,
  );
  if (!endUser) {
    return {
      kind: "error",
      response: jsonError(
        401,
        "INVALID_IDENTITY_TOKEN",
        "Invalid identity token",
      ),
    };
  }

  return { kind: "identified", endUser };
}

/** Anonymous callers must never reach a conversation owned by an end user. */
export async function getConversationForAnonymousCaller(
  chatService: ChatService,
  conversationId: string,
  domainId: string,
) {
  const conversation = await chatService.getConversationForDomain(
    conversationId,
    domainId,
  );
  if (conversation.endUserId) throw notFound();
  return conversation;
}

const forbidden = () =>
  new ConversationServiceError(403, "FORBIDDEN", "Domain secret mismatch");

const workspaceForbidden = () =>
  new ConversationServiceError(
    403,
    "FORBIDDEN",
    "You are not a member of this workspace",
  );

const forbiddenMutation = () =>
  new ConversationServiceError(
    403,
    "FORBIDDEN",
    "Viewers can only read conversations",
  );

export const CONTEXT_WINDOW_MESSAGES = 10;

/** CORS headers — widget runs inside arbitrary host pages. */
export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-embed-secret, authorization",
};

/** JSON error helper with CORS headers. */
export function jsonError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: CORS_HEADERS });
}

/** Assembles the full system prompt from 8 parts concatenated at runtime. */
export function systemPromptFor(
  domain: {
    slug: string;
    businessType: BusinessType | null;
    locations?: unknown;
  },
  agent: {
    name: string | null;
    description: string | null;
    instructions: string | null;
    systemPrompt: string | null;
    tools: string[] | null;
    filterQuestions: unknown;
  },
  catalog: {
    name: string;
    priceCents: number;
    currency: string;
    productUrl?: string | null;
  }[],
  bookingConfig?: {
    availableDays: number[];
    availableStart: string;
    availableEnd: string;
    slotDuration: number;
    minNoticeHours: number;
  } | null,
): string {
  const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const filterQuestions = Array.isArray(agent.filterQuestions)
    ? agent.filterQuestions.filter((question): question is string => typeof question === "string" && question.trim().length > 0)
    : [];
  const catalogLine = catalog.length > 0
    ? `Product catalog (sell ONLY from this list, using sell_product; never invent prices):\n${catalog
        .map((product) => {
          const price = `${formatDecimal({ amountMinor: product.priceCents, currency: product.currency })} ${currencyCode({ amountMinor: product.priceCents, currency: product.currency })}`;
          const page = product.productUrl ? ` — page: ${product.productUrl}` : "";
          return `- ${product.name} — ${price}${page}`;
        })
        .join("\n")}\nWhen the visitor asks for product recommendations, wants to see what the recommended products look like, or asks to view options before buying, call sell_product with the chosen catalog product name. That call renders a product card in the widget showing the product image, name, and price. For a recommendation or budget-based bundle, call sell_product for each recommended product instead of answering with prose only.`
    : "There are no products in the catalog yet. Direct purchase interest to create_payment for a custom amount, or offer to escalate.";
  const filterLine = filterQuestions.length > 0
    ? `Before capturing an email, name or offering to sell, ask these filter questions one at a time (do not dump them all at once):\n${filterQuestions.map((question) => `- ${question}`).join("\n")}\nWhen the visitor has answered, call capture_email and include the answers in its answers argument.`
    : "";
  const bookingLine = bookingConfig
    ? `Booking availability: ${DAY_NAMES.filter((_, dayIndex) => bookingConfig.availableDays.includes(dayIndex)).join(", ")}, ${bookingConfig.availableStart}–${bookingConfig.availableEnd} (slot: ${bookingConfig.slotDuration}min, min notice: ${bookingConfig.minNoticeHours}h). When the visitor suggests a time, verify it falls within these hours using book_appointment — the system will check availability.`
    : "";
  const businessConfig = getBusinessTypeConfig(domain.businessType);
  const locations = resolveDomainLocations(domain.locations);
  const locationsLine = domainLocationsPrompt(locations);
  const locationRule = locationsLine
    ? "Locations: when your answer names a specific place a visitor could visit — a street address, office, branch, shop, or venue — wrap that place in a location tag exactly like this: [[location: 123 Example Street, City]]. If the place is one of the business locations listed above, use that location's exact tag instead of a generic tag. The widget turns the tag into a tap-to-open maps link. Use the specific address or place name inside a generic tag, not a phrase such as our office or here. Only tag a place that appears in the knowledge results, tool results, the business information above, the business locations listed above, or the visitor's message; never guess or invent a location. Do not tag broad regions, countries, or online services."
    : "Locations: when your answer names a specific place a visitor could visit — a street address, office, branch, shop, or venue — wrap that place in a location tag exactly like this: [[location: 123 Example Street, City]]. The widget turns the tag into a tap-to-open Google Maps link. Use the specific address or place name inside the tag, not a phrase such as our office or here. Only tag a place that appears in the knowledge results, tool results, the business information above, or the visitor's message; never guess or invent a location. Do not tag broad regions, countries, or online services.";
  const knowledgeLocationFallback = agent.tools?.includes("answer_knowledge")
    ? "If the visitor asks about branches, outlets, offices, or locations and no saved locations are listed above, call answer_knowledge and answer from the knowledge results, including crawled pages. Do not say you lack location information until you have checked."
    : "";
  const parts = [
    agent.systemPrompt?.trim() || businessConfig.defaultSystemPrompt,
    agent.description ? `About this business: ${agent.description}` : "",
    agent.instructions ? `Guidelines:\n${agent.instructions}` : "",
    agent.tools?.length
      ? `Available tools: ${agent.tools.join(", ")}`
      : "",
    `You are the assistant of the business on domain "${domain.slug}".`,
    "Knowledge results may include a Source URL. When you answer from such an entry, cite the page as a markdown link using its title and the exact URL. Never invent, guess, or construct URLs from the domain slug; only use URLs supplied by knowledge results, the product catalog, or tool results, and do not add a link when no source URL was supplied.",
    locationsLine,
    locationRule,
    knowledgeLocationFallback,
    "Appointments and payments are live: use book_appointment to schedule calls and create_payment (or sell_product) for purchases. Never create either without the visitor's agreement.",
    bookingLine,
    filterLine,
    catalogLine,
    // Without this, a resolved handoff stays in the transcript and the model
    // keeps deferring to a human who is no longer handling the chat.
    "Conversation state: you are the active assistant and no human is currently handling this chat. If earlier messages mention a human agent, a teammate, or an escalation, that handoff is over — answer the visitor's latest message yourself. Never tell the visitor a human will reply or that they have already been connected to one. Escalate again only if they ask for a human or the request needs one.",
  ];
  return parts.filter(Boolean).join("\n\n");
}

/** SSE delta stream constants. */
const DELTA_INTERVAL_MS = 1000;
const DELTA_MAX_WAIT_MS = 8000;
/** With a broker, polling only covers missed notifications. */
const DELTA_BROKER_FALLBACK_MS = 5000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * SSE delta stream: pushes messages after `since` as they appear, then closes
 * after ~8s. Holding the stream open lets the client receive several messages
 * without reconnecting after each one. With a broker, the loop wakes on a
 * notification and only polls as a fallback.
 */
export function buildDeltaStream(
  listMessagesSince: (id: string, since: Date, sender?: "owner") => Promise<unknown[]>,
  conversationId: string,
  since: Date,
  senderFilter: "owner" | undefined,
  options: {
    maxWaitMs?: number;
    intervalMs?: number;
    subscribe?: (conversationId: string) => ChatMessageSubscription;
  } = {},
) {
  const maxWaitMs = options.maxWaitMs ?? DELTA_MAX_WAIT_MS;
  const intervalMs = options.intervalMs ?? DELTA_INTERVAL_MS;

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (payload: unknown) =>
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
        );

      const start = Date.now();
      const sentIds = new Set<string>();
      let cursor = since;
      const subscription = options.subscribe?.(conversationId) ?? null;
      try {
        for (;;) {
          // Ask from the advanced cursor, not the original `since`, so each
          // poll only reads messages that arrived after the previous one.
          const rows = (await listMessagesSince(
            conversationId,
            cursor,
            senderFilter,
          )) as Array<{ id?: string; createdAt?: Date }>;

          for (const message of rows) {
            if (message.id && sentIds.has(message.id)) continue;
            if (message.id) sentIds.add(message.id);
            if (
              message.createdAt instanceof Date &&
              message.createdAt.getTime() > cursor.getTime()
            ) {
              cursor = message.createdAt;
            }
            send({ type: "message", message });
          }

          if (Date.now() - start >= maxWaitMs) {
            // The cursor is the last database timestamp we sent, never the
            // application server's clock. A message inserted during the query
            // gap is newer, so the next stream picks it up.
            send({
              type: "done",
              conversationId,
              cursor: cursor.toISOString(),
            });
            break;
          }

          if (subscription) {
            const remaining = Math.max(1, maxWaitMs - (Date.now() - start));
            await subscription.wait(Math.min(intervalMs, remaining));
          } else {
            await sleep(intervalMs);
          }
        }
      } catch (error) {
        console.error({ err: error }, "delta_stream_failed");
        send({ type: "error", code: "DELTA_ERROR", message: "Delta stream failed" });
      } finally {
        subscription?.close();
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive",
      ...CORS_HEADERS,
    },
  });
}

/** Notification cleanup must never make a conversation action fail. */
async function markNotificationsReadQuietly(
  db: Database,
  userId: string,
  conversationId: string,
) {
  try {
    await markConversationNotificationsRead(db, userId, conversationId);
  } catch (error) {
    console.error("notification_mark_read_failed", conversationId, error);
  }
}

export type ConversationListQueryRow = {
  conversation: typeof conversations.$inferSelect;
  agentName: string;
  domainSlug: string;
  domainName: string;
  endUserName: string | null;
  endUserEmail: string | null;
  endUserExternalId: string | null;
  lastMessageContent: string | null;
  lastMessageSender: "visitor" | "owner" | "assistant" | null;
  lastMessageCreatedAt: Date | null;
  firstUserMessageContent: string | null;
  unreadCount: number | null;
};

export function conversationListTitle(
  title: string | null,
  firstUserMessageContent: string | null,
) {
  if (title !== null) return title;
  if (firstUserMessageContent === null) return null;
  return firstUserMessageContent.length > 60
    ? `${firstUserMessageContent.slice(0, 60)}…`
    : firstUserMessageContent;
}

export function mapConversationListRow(row: ConversationListQueryRow) {
  const lastMessage =
    row.lastMessageCreatedAt !== null &&
    row.lastMessageContent !== null &&
    row.lastMessageSender !== null
      ? {
          content: row.lastMessageContent,
          sender: row.lastMessageSender,
          createdAt: row.lastMessageCreatedAt,
        }
      : null;

  return {
    ...row.conversation,
    title: conversationListTitle(
      row.conversation.title,
      row.firstUserMessageContent,
    ),
    agentName: row.agentName,
    domainSlug: row.domainSlug,
    domainName: row.domainName,
    endUserName: row.endUserName,
    endUserEmail: row.endUserEmail,
    endUserExternalId: row.endUserExternalId,
    lastMessage,
    unread: row.unreadCount ?? 0,
  };
}

/**
 * Public chat persistence: conversations and messages keyed by a widget
 * visitor. No session user here — the caller (chat API route) authenticates
 * the domain via embed secret and enforces plan limits.
 */
export function createChatService(deps: {
  db: Database;
  /** Wake other instances' SSE streams after a message insert. */
  publishMessage?: (conversationId: string) => void;
  /** Subscribe an SSE stream to message notifications. */
  subscribeToMessages?: (conversationId: string) => ChatMessageSubscription;
}) {
  const { db } = deps;

  const requireConversation = async (id: string) => {
    const [conversation] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, id))
      .limit(1);
    if (!conversation) throw notFound();
    return conversation;
  };

  /**
   * Access guard for dashboard operations. A conversation is reachable when
   * the caller is a member of the workspace that owns its domain; the role
   * decides whether they may change it. The domain creator is not special.
   */
  const requireConversationAccess = async (
    id: string,
    userId: string,
    mutate = false,
  ) => {
    const [row] = await db
      .select({
        conversation: conversations,
        role: workspaceMembers.role,
        domainId: domains.id,
      })
      .from(conversations)
      .innerJoin(agents, eq(conversations.agentId, agents.id))
      .innerJoin(domains, eq(agents.domainId, domains.id))
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, domains.workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      )
      .where(eq(conversations.id, id))
      .limit(1);
    if (!row) throw notFound();
    if (mutate && !roleCanEditDomainData(row.role)) throw forbiddenMutation();
    return { conversation: row.conversation, domainId: row.domainId };
  };

  const findOpenConversationForEndUserRow = async (
    domainId: string,
    endUserId: string,
  ) => {
    const [row] = await db
      .select({ conversation: conversations })
      .from(conversations)
      .innerJoin(agents, eq(conversations.agentId, agents.id))
      .where(
        and(
          eq(agents.domainId, domainId),
          eq(conversations.endUserId, endUserId),
          inArray(conversations.status, ["active", "escalated"]),
        ),
      )
      .orderBy(desc(conversations.updatedAt))
      .limit(1);
    return row?.conversation ?? null;
  };

  return {
    /** Resolves a domain by its embed secret (public widget auth). */
    resolveDomainBySecret: async (secret: string) => {
      const [domain] = await db
        .select()
        .from(domains)
        .where(eq(domains.embedSecret, secret))
        .limit(1);
      if (!domain) throw forbidden();
      return domain;
    },

    /** Returns the chosen widget agent, falling back to the oldest agent. */
    defaultAgentForDomain: async (domainId: string) => {
      const [chosen] = await db
        .select({ agentId: domainAgentDefaults.agentId })
        .from(domainAgentDefaults)
        .where(eq(domainAgentDefaults.domainId, domainId))
        .limit(1);

      if (chosen) {
        const [agent] = await db
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.id, chosen.agentId),
              eq(agents.domainId, domainId),
            ),
          )
          .limit(1);
        if (agent) return agent;
      }

      const [agent] = await db
        .select()
        .from(agents)
        .where(eq(agents.domainId, domainId))
        .orderBy(agents.createdAt)
        .limit(1);
      return agent ?? null;
    },

    /** Reuses an open conversation for a visitor or creates a new one. */
    findOrCreateConversation: async (input: {
      agentId: string;
      visitorId: string;
    }) => {
      const [existing] = await db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.agentId, input.agentId),
            eq(conversations.visitorId, input.visitorId),
            eq(conversations.status, "active"),
          ),
        )
        .orderBy(desc(conversations.createdAt))
        .limit(1);

      if (existing) return existing;

      const [created] = await db
        .insert(conversations)
        .values({
          agentId: input.agentId,
          visitorId: input.visitorId,
        })
        .returning();
      if (!created) {
        throw new Error("Failed to create conversation");
      }
      return created;
    },

    /** An identified customer scoped to the domain that issued the pass. */
    getEndUser: async (id: string, domainId: string) => {
      const [endUser] = await db
        .select()
        .from(endUsers)
        .where(and(eq(endUsers.id, id), eq(endUsers.domainId, domainId)))
        .limit(1);
      return endUser ?? null;
    },

    /** The one open identified conversation for a customer, if any. */
    findOpenConversationForEndUser: async (
      domainId: string,
      endUserId: string,
    ) => findOpenConversationForEndUserRow(domainId, endUserId),

    /** A conversation only when it belongs to this domain and end user. */
    getConversationForEndUser: async (
      id: string,
      domainId: string,
      endUserId: string,
    ) => {
      const [row] = await db
        .select({ conversation: conversations })
        .from(conversations)
        .innerJoin(agents, eq(conversations.agentId, agents.id))
        .where(
          and(
            eq(conversations.id, id),
            eq(agents.domainId, domainId),
            eq(conversations.endUserId, endUserId),
          ),
        )
        .limit(1);

      if (!row) throw notFound();
      return row.conversation;
    },

    /**
     * Resumes the customer's open conversation or creates one. Two devices
     * can race on the first message; the partial unique index decides, and the
     * loser re-reads the winner.
     */
    findOrCreateConversationForEndUser: async (input: {
      domainId: string;
      endUserId: string;
      agentId: string;
    }) => {
      const existing = await findOpenConversationForEndUserRow(
        input.domainId,
        input.endUserId,
      );
      if (existing) return existing;

      try {
        const [created] = await db
          .insert(conversations)
          .values({
            agentId: input.agentId,
            endUserId: input.endUserId,
            visitorId: null,
          })
          .returning();
        if (!created) {
          throw new Error("Failed to create conversation");
        }
        return created;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const winner = await findOpenConversationForEndUserRow(
          input.domainId,
          input.endUserId,
        );
        if (winner) return winner;
        throw error;
      }
    },

    getConversation: async (id: string) => {
      return requireConversation(id);
    },

    /** A conversation only if its agent belongs to the given domain. */
    getConversationForDomain: async (id: string, domainId: string) => {
      const [row] = await db
        .select({ conversation: conversations })
        .from(conversations)
        .innerJoin(agents, eq(conversations.agentId, agents.id))
        .where(
          and(eq(conversations.id, id), eq(agents.domainId, domainId)),
        )
        .limit(1);

      if (!row) throw notFound();
      return row.conversation;
    },

    /** A conversation if the caller is a member of its domain's workspace. */
    getConversationForMember: async (id: string, userId: string) => {
      const [row] = await db
        .select({
          conversation: conversations,
          agentName: agents.name,
          domainSlug: domains.slug,
          domainName: domains.name,
        })
        .from(conversations)
        .innerJoin(agents, eq(conversations.agentId, agents.id))
        .innerJoin(domains, eq(agents.domainId, domains.id))
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, domains.workspaceId),
            eq(workspaceMembers.userId, userId),
          ),
        )
        .where(eq(conversations.id, id))
        .limit(1);

      if (!row) throw notFound();
      return {
        ...row.conversation,
        agentName: row.agentName,
        domainSlug: row.domainSlug,
        domainName: row.domainName,
      };
    },

    /** Resolve the domain behind a conversation for a workspace member. */
    getConversationDomainForMember: async (id: string, userId: string) => {
      const [row] = await db
        .select({ domainId: domains.id })
        .from(conversations)
        .innerJoin(agents, eq(conversations.agentId, agents.id))
        .innerJoin(domains, eq(agents.domainId, domains.id))
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, domains.workspaceId),
            eq(workspaceMembers.userId, userId),
          ),
        )
        .where(eq(conversations.id, id))
        .limit(1);

      return row?.domainId ?? null;
    },

    /**
     * Conversations across all domains of a workspace, newest activity first.
     * Pass `domainId` to scope the list to one domain; omit it for the
     * explicitly labelled All domains view.
     */
    listConversationsForWorkspace: async (
      userId: string,
      workspaceId: string,
      options: { domainId?: string; limit?: number } = {},
    ) => {
      const role = await findWorkspaceRole(db, workspaceId, userId);
      if (!role) throw workspaceForbidden();

      const { domainId, limit = 100 } = options;
      const filters = [eq(domains.workspaceId, workspaceId)];
      if (domainId) filters.push(eq(domains.id, domainId));

      const lastMessage = db
        .select({
          content: messages.content,
          sender: messages.sender,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(eq(messages.conversationId, conversations.id))
        .orderBy(desc(messages.createdAt))
        .limit(1)
        .as("last_message");

      const firstUserMessage = db
        .select({ content: messages.content })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conversations.id),
            eq(messages.role, "user"),
          ),
        )
        .orderBy(messages.createdAt)
        .limit(1)
        .as("first_user_message");

      const unread = db
        .select({ count: sql<number>`count(*)::int`.as("count") })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conversations.id),
            ne(messages.sender, "owner"),
            gt(messages.createdAt, conversations.ownerSeenAt),
          ),
        )
        .as("unread");

      const rows = await db
        .select({
          conversation: conversations,
          agentName: agents.name,
          domainSlug: domains.slug,
          domainName: domains.name,
          endUserName: endUsers.name,
          endUserEmail: endUsers.email,
          endUserExternalId: endUsers.externalId,
          lastMessageContent: lastMessage.content,
          lastMessageSender: lastMessage.sender,
          lastMessageCreatedAt: lastMessage.createdAt,
          firstUserMessageContent: firstUserMessage.content,
          unreadCount: unread.count,
        })
        .from(conversations)
        .innerJoin(agents, eq(conversations.agentId, agents.id))
        .innerJoin(domains, eq(agents.domainId, domains.id))
        .leftJoin(endUsers, eq(conversations.endUserId, endUsers.id))
        .leftJoinLateral(lastMessage, sql`true`)
        .leftJoinLateral(firstUserMessage, sql`true`)
        .leftJoinLateral(unread, sql`true`)
        .where(and(...filters))
        .orderBy(desc(conversations.updatedAt))
        .limit(limit);

      return rows.map(mapConversationListRow);
    },

    /** Messages created after `since`, optionally restricted to a sender. */
    listMessagesSince: async (
      id: string,
      since: Date,
      sender?: "visitor" | "owner" | "assistant",
    ) => {
      await requireConversation(id);
      const filters = [
        eq(messages.conversationId, id),
        gte(messages.createdAt, since),
      ];
      if (sender) filters.push(eq(messages.sender, sender));
      const rows = await db
        .select()
        .from(messages)
        .where(and(...filters))
        .orderBy(messages.createdAt);
      return rows;
    },

    /** A member replies to a conversation; rejects closed/resolved ones. */
    appendOwnerMessage: async (
      id: string,
      userId: string,
      content: string,
    ) => {
      const { conversation } = await requireConversationAccess(
        id,
        userId,
        true,
      );
      if (
        conversation.status === "resolved" ||
        conversation.status === "closed"
      ) {
        throw new ConversationServiceError(
          409,
          "CONVERSATION_CLOSED",
          "This conversation is closed; reopen it to reply",
        );
      }
      const message = await db
        .insert(messages)
        .values({
          conversationId: id,
          role: "user",
          sender: "owner",
          content,
        })
        .returning();
      const created = message[0];
      if (!created) {
        throw new Error("Failed to insert message");
      }
      await db
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, id));
      await markNotificationsReadQuietly(db, userId, id);
      deps.publishMessage?.(id);
      return created;
    },

    /** Marks the conversation as seen by an editor (clears unread). */
    markConversationSeen: async (id: string, userId: string) => {
      await requireConversationAccess(id, userId, true);
      await db
        .update(conversations)
        .set({ ownerSeenAt: new Date(), updatedAt: new Date() })
        .where(eq(conversations.id, id));
      await markNotificationsReadQuietly(db, userId, id);
    },

    /** Status change for a workspace member (resolve/close/reopen/…). */
    setConversationStatusForMember: async (
      id: string,
      userId: string,
      status: "active" | "escalated" | "resolved" | "closed",
    ) => {
      await requireConversationAccess(id, userId, true);
      let updated: typeof conversations.$inferSelect | undefined;
      try {
        [updated] = await db
          .update(conversations)
          .set({ status, updatedAt: new Date() })
          .where(eq(conversations.id, id))
          .returning();
      } catch (error) {
        if (isUniqueViolation(error)) throw openConversationConflict();
        throw error;
      }
      if (status !== "escalated") {
        await markNotificationsReadQuietly(db, userId, id);
      }
      return updated;
    },

    /** Total conversations created today across the given domains. */
    countConversationsTodayForDomains: async (domainIds: string[]) => {
      if (domainIds.length === 0) return 0;

      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);

      const [row] = await db
        .select({ count: count() })
        .from(conversations)
        .innerJoin(agents, eq(conversations.agentId, agents.id))
        .where(
          and(
            inArray(agents.domainId, domainIds),
            gte(conversations.createdAt, startOfDay),
          ),
        );

      return row?.count ?? 0;
    },

    /** Conversation count for a domain since local midnight (plan limit). */
    countDomainConversationsToday: async (domainId: string) => {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);

      const agentIds = db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.domainId, domainId));

      const [row] = await db
        .select({ count: count() })
        .from(conversations)
        .where(
          and(
            gte(conversations.createdAt, startOfDay),
            inArray(conversations.agentId, agentIds),
          ),
        );

      return row?.count ?? 0;
    },

    /** Messages of a conversation, oldest first, capped at `limit`. */
    listMessages: async (id: string, limit = 100) => {
      await requireConversation(id);
      const rows = await db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, id))
        .orderBy(desc(messages.createdAt))
        .limit(limit);
      return rows.reverse();
    },

    /** Last N user/assistant messages for the AI context window. */
    contextMessages: async (id: string, limit = CONTEXT_WINDOW_MESSAGES) => {
      await requireConversation(id);
      const rows = await db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, id))
        .orderBy(desc(messages.createdAt))
        .limit(limit);
      const context: {
        role: "user" | "assistant";
        content: string;
      }[] = [];
      for (const row of rows.reverse()) {
        if (row.role === "user" || row.role === "assistant") {
          context.push({ role: row.role, content: row.content });
        }
      }
      return context;
    },

    /** Appends a message; bumps the conversation updatedAt. */
    appendMessage: async (
      conversationId: string,
      input: {
        role: "user" | "assistant" | "system" | "tool";
        content: string;
        toolCallId?: string;
        metadata?: string;
        sender?: "visitor" | "owner" | "assistant";
      },
    ) => {
      const body = appendMessageSchema.parse(input);
      await requireConversation(conversationId);

      const sender =
        body.sender ?? (body.role === "user" ? "visitor" : "assistant");
      const [row] = await db
        .insert(messages)
        .values({
          conversationId,
          role: body.role,
          sender,
          content: body.content,
          ...(body.toolCallId ? { toolCallId: body.toolCallId } : {}),
          ...(body.metadata ? { metadata: body.metadata } : {}),
        })
        .returning();

      await db
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, conversationId));

      deps.publishMessage?.(conversationId);
      return row;
    },

    /** Marks a conversation (e.g. escalated by the agent). */
    setConversationStatus: async (
      id: string,
      status: "active" | "escalated" | "resolved" | "closed",
    ) => {
      await requireConversation(id);
      try {
        const [updated] = await db
          .update(conversations)
          .set({ status, updatedAt: new Date() })
          .where(eq(conversations.id, id))
          .returning();
        return updated;
      } catch (error) {
        if (isUniqueViolation(error)) throw openConversationConflict();
        throw error;
      }
    },

    /** Active products for a domain (used in system prompt + sell_product). */
    getProductCatalog: async (domainId: string) => {
      const catalog = await db
        .select({
          name: products.name,
          priceCents: products.priceCents,
          currency: products.currency,
          imageUrl: products.imageUrl,
          productUrl: products.productUrl,
          description: products.description,
        })
        .from(products)
        .where(
          and(
            eq(products.domainId, domainId),
            eq(products.active, true),
          ),
        );
      return catalog.map((product) => ({
        ...product,
        productUrl:
          product.productUrl && isProductPageUrl(product.productUrl)
            ? product.productUrl
            : null,
      }));
    },

    /** Booking settings for a domain (used in system prompt). */
    getBookingConfig: async (domainId: string) => {
      const [config] = await db
        .select()
        .from(bookingSettings)
        .where(eq(bookingSettings.domainId, domainId))
        .limit(1);
      return config ?? null;
    },

    /**
     * SSE delta stream: waits for new messages after `since` and pushes them.
     * The caller has already authorized the conversation, so polling must not
     * re-check it on every tick.
     */
    streamDelta: (
      conversationId: string,
      since: Date,
      senderFilter: "owner" | undefined,
    ) => {
      return buildDeltaStream(
        (conversationId, cursor, sender) =>
          db
            .select({
              id: messages.id,
              role: messages.role,
              sender: messages.sender,
              content: messages.content,
              createdAt: messages.createdAt,
            })
            .from(messages)
            .where(
              and(
                eq(messages.conversationId, conversationId),
                gte(messages.createdAt, cursor),
                sender ? eq(messages.sender, sender) : undefined,
              ),
            )
            .orderBy(messages.createdAt),
        conversationId,
        since,
        senderFilter,
        deps.subscribeToMessages
          ? {
              subscribe: deps.subscribeToMessages,
              intervalMs: DELTA_BROKER_FALLBACK_MS,
            }
          : {},
      );
    },
  };
}

export type ChatService = ReturnType<typeof createChatService>;

// ---------------------------------------------------------------------------
// Handler functions — standalone, no self-reference issues.
// These are called by the Next.js route with the chatService instance.
// ---------------------------------------------------------------------------

type AiService = {
  isConfigured: boolean;
  streamChat: (opts: {
    systemPrompt: string;
    messages: { role: "user" | "assistant"; content: string }[];
    tools?: AgentToolName[];
    executeTool: (name: AgentToolName, args: Record<string, unknown>) => Promise<string>;
    temperature?: number;
    signal?: AbortSignal;
  }) => AsyncIterable<{ type: string; delta?: string; name?: AgentToolName; args?: Record<string, unknown> }>;
};

type Logger = { info: (...args: unknown[]) => void; error: (...args: unknown[]) => void };

/**
 * The model SDK surfaces raw provider text ("429 status code (no body)",
 * "Connection error."). Customers must never see that: the original error is
 * logged by the caller, and this returns a calm, actionable sentence instead.
 */
export function customerFacingAiErrorMessage(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 429
  ) {
    return "I'm a bit busy right now. Please try again in a moment.";
  }
  if (isAiModelUnavailableError(error)) {
    return "I'm having trouble reaching the assistant right now. Let me connect you with a human agent.";
  }
  return "I couldn't finish that reply. Please try again.";
}

export type EscalateConversationDeps = {
  db: Database;
  domain: { id: string; slug: string };
  conversationId: string;
  chatService: ChatService;
  logger: Logger;
  /** Why the handoff is happening, e.g. "model_unavailable". */
  reason?: string;
};

/**
 * Marks a conversation as escalated and notifies the workspace's editors.
 * Shared by the LLM `escalate` tool and by the widget's manual "escalate to a
 * human" handoff so both paths notify the same people.
 */
export async function escalateConversationToHuman(deps: EscalateConversationDeps): Promise<void> {
  const { db, domain, conversationId, chatService, logger, reason } = deps;

  // Read the previous status so a repeated tool call cannot send a second
  // email or reopen an already-read notification for the same episode.
  const [currentConversation] = await db
    .select({ status: conversations.status })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  const wasEscalated = currentConversation?.status === "escalated";

  await chatService.setConversationStatus(conversationId, "escalated");
  logger.info({ conversationId, reason }, "conversation_escalated");

  try {
    const [domainRow] = await db
      .select({
        workspaceId: domains.workspaceId,
        domainName: domains.name,
      })
      .from(domains)
      .where(eq(domains.id, domain.id))
      .limit(1);

    if (!domainRow) {
      logger.error(
        { conversationId, domainId: domain.id },
        "escalation_domain_missing",
      );
      return;
    }

    const [visitorMessage] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.sender, "visitor"),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);

    // Escalations belong to the workspace, not to the person who created the
    // domain. Notify every member who can act on the inbox; viewers only see
    // the shared badge and do not get a per-user notification.
    const recipients = await db
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, domainRow.workspaceId),
          inArray(workspaceMembers.role, ["owner", "admin", "member"]),
        ),
      );

    try {
      await notifyConversationEscalatedMany(
        db,
        recipients.map((recipient) => ({
          userId: recipient.userId,
          workspaceId: domainRow.workspaceId,
          domainId: domain.id,
          conversationId,
          domainName: domainRow.domainName,
          message: visitorMessage?.content ?? null,
          reason: typeof reason === "string" ? reason : null,
        })),
        wasEscalated ? "ensure" : "reopen",
      );
    } catch (notificationError) {
      logger.error(
        { err: notificationError, conversationId },
        "escalation_notification_failed",
      );
    }

    if (wasEscalated) return;

    try {
      // Email the workspace owner as the accountable recipient. Every editor
      // already has the in-app notification and the shared sidebar badge.
      const [workspaceRow] = await db
        .select({ ownerId: workspaces.ownerId })
        .from(workspaces)
        .where(eq(workspaces.id, domainRow.workspaceId))
        .limit(1);
      const [ownerRow] = workspaceRow
        ? await db
            .select({ email: authUser.email })
            .from(authUser)
            .where(eq(authUser.id, workspaceRow.ownerId))
            .limit(1)
        : [];
      if (ownerRow?.email) {
        const dashboardUrl = `${absoluteUrl(process.env.BETTER_AUTH_URL ?? "", APP_ROUTES.DASHBOARD_CONVERSATIONS)}?conversationId=${conversationId}`;
        const template = escalationNotificationTemplate({
          domainName: domainRow.domainName,
          dashboardUrl,
          firstMessage: visitorMessage?.content ?? null,
          reason: typeof reason === "string" ? reason : undefined,
        });
        await sendTransactional({
          to: ownerRow.email,
          subject: template.subject,
          text: template.text,
          html: template.html,
        });
      }
    } catch (emailError) {
      logger.error({ err: emailError, conversationId }, "escalation_email_failed");
    }
  } catch (lookupError) {
    logger.error(
      { err: lookupError, conversationId },
      "escalation_lookup_failed",
    );
  }
}

/** POST /api/chat/escalate — visitor-initiated handoff to a human agent. */
export async function handleChatEscalate(
  request: Request,
  handlerDeps: {
    db: Database;
    chatService: ChatService;
    logger: Logger;
  },
): Promise<Response> {
  const { db, chatService, logger } = handlerDeps;
  const secret = request.headers.get("x-embed-secret");
  if (!secret) return jsonError(401, "MISSING_SECRET", "Missing embed secret");

  let body: { conversationId?: string; reason?: string };
  try {
    body = (await request.json()) as { conversationId?: string; reason?: string };
  } catch {
    return jsonError(400, "INVALID_BODY", "Invalid body");
  }
  if (!body?.conversationId) {
    return jsonError(400, "INVALID_BODY", "conversationId is required");
  }

  const domain = await chatService.resolveDomainBySecret(secret);
  const identity = await resolveChatIdentity(chatService, request, domain);
  if (identity.kind === "error") return identity.response;

  let conversation;
  try {
    conversation =
      identity.kind === "identified"
        ? await chatService.getConversationForEndUser(
            body.conversationId,
            domain.id,
            identity.endUser.id,
          )
        : await getConversationForAnonymousCaller(
            chatService,
            body.conversationId,
            domain.id,
          );
  } catch (error) {
    if (error instanceof ConversationServiceError) {
      return jsonError(error.status, error.code, error.message);
    }
    throw error;
  }

  await escalateConversationToHuman({
    db,
    domain,
    conversationId: conversation.id,
    chatService,
    logger,
    reason: typeof body.reason === "string" ? body.reason : undefined,
  });

  return new Response(JSON.stringify({ ok: true, conversationId: conversation.id }), {
    status: 200,
    headers: { ...CORS_HEADERS, "content-type": "application/json" },
  });
}

/** POST /api/chat — streams AI response as SSE. */
export async function handleChatPost(
  chatService: ChatService,
  db: Database,
  request: Request,
  handlerDeps: {
    aiService: AiService;
    /**
     * Optional per-domain override for BYOA. Returns null for the platform
     * default; a thrown error falls back to `aiService` so a broken user
     * configuration never takes a customer's widget offline.
     */
    resolveAiService?: (domain: {
      id: string;
      workspaceId: string;
    }) => Promise<AiService | null>;
    portalService: PortalService;
    knowledgeService: ReadKnowledgeService;
    chatRateLimiter: { check: (key: string) => boolean | Promise<boolean> };
    logger: Logger;
  },
) {
  const {
    aiService,
    resolveAiService,
    portalService,
    knowledgeService,
    chatRateLimiter,
    logger,
  } = handlerDeps;

  const secret = request.headers.get("x-embed-secret");
  if (!secret) return jsonError(401, "MISSING_SECRET", "Missing embed secret");

  let body: SendMessageInput;
  try {
    body = sendMessageSchema.parse(await request.json());
  } catch (error) {
    const details =
      error instanceof Error ? JSON.stringify(error, null, 1) : "Invalid body";
    return jsonError(400, "INVALID_BODY", details);
  }

  try {
    const domain = await chatService.resolveDomainBySecret(secret);
    const identity = await resolveChatIdentity(chatService, request, domain);
    if (identity.kind === "error") return identity.response;
    const endUserId =
      identity.kind === "identified" ? identity.endUser.id : null;

    // Identified people are limited by their end user id, not the browser id
    // the widget happens to send. Anonymous chat keeps the existing visitor
    // key.
    const rateKey = endUserId
      ? `chat:${domain.id}:user:${endUserId}`
      : `chat:${domain.id}:${body.visitorId}`;
    const [agent, rateAllowed] = await Promise.all([
      chatService.defaultAgentForDomain(domain.id),
      chatRateLimiter.check(rateKey),
    ]);
    if (!agent) {
      return jsonError(
        404,
        "NO_AGENT",
        "This domain has no agent configured yet",
      );
    }
    if (!rateAllowed) {
      return jsonError(
        429,
        "RATE_LIMITED",
        "Too many messages, slow down a bit",
      );
    }

    let conversationId = body.conversationId;
    if (conversationId) {
      try {
        const conversation = endUserId
          ? await chatService.getConversationForEndUser(
              conversationId,
              domain.id,
              endUserId,
            )
          : await getConversationForAnonymousCaller(
              chatService,
              conversationId,
              domain.id,
            );
        conversationId = conversation.id;

        // A resolved conversation is no longer "open". If another device has
        // already started the next thread, continue that one instead of
        // reopening a second open conversation (which the partial unique index
        // would reject).
        if (
          endUserId &&
          (conversation.status === "resolved" ||
            conversation.status === "closed")
        ) {
          const open = await chatService.findOpenConversationForEndUser(
            domain.id,
            endUserId,
          );
          if (open && open.id !== conversation.id) {
            conversationId = open.id;
          }
        }
      } catch (error) {
        if (error instanceof ConversationServiceError) {
          return jsonError(error.status, error.code, error.message);
        }
        throw error;
      }
    } else {
      const today =
        await chatService.countDomainConversationsToday(domain.id);
      try {
        const limits = getPlanLimits(domain.plan);
        if (today >= limits.conversationsPerDay) {
          throw new PlanLimitError(
            429,
            "CONVERSATION_LIMIT_EXCEEDED",
            `Your plan allows ${limits.conversationsPerDay} widget conversations per day`,
          );
        }
      } catch (error) {
        if (error instanceof PlanLimitError) {
          return jsonError(error.status, error.code, error.message);
        }
        throw error;
      }

      const conversation = endUserId
        ? await chatService.findOrCreateConversationForEndUser({
            domainId: domain.id,
            endUserId,
            agentId: agent.id,
          })
        : await chatService.findOrCreateConversation({
            agentId: agent.id,
            visitorId: body.visitorId,
          });
      conversationId = conversation.id;
    }

    const visitorMessage = await chatService.appendMessage(conversationId, {
      role: "user",
      content: body.message,
    });
    if (!visitorMessage) {
      throw new Error("Failed to persist visitor message");
    }

    // A human has taken over. Keep recording the visitor's messages (so the
    // human sees them) but do not let the AI answer until the escalation is
    // resolved or closed. `escalated` tells the shell to keep its replying
    // loader up instead of rendering the empty-turn fallback.
    const conversation = endUserId
      ? await chatService.getConversationForEndUser(
          conversationId,
          domain.id,
          endUserId,
        )
      : await getConversationForAnonymousCaller(
          chatService,
          conversationId,
          domain.id,
        );
    if (conversation.status === "escalated") {
      logger.info({ conversationId }, "chat_paused_for_human");
      return new Response(
        `data: ${JSON.stringify({
          type: "done",
          conversationId,
          escalated: true,
          cursor: visitorMessage.createdAt.toISOString(),
        })}\n\n`,
        {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            "x-accel-buffering": "no",
            connection: "keep-alive",
            ...CORS_HEADERS,
          },
        },
      );
    }

    // A new visitor message brings a finished conversation back to life so the
    // AI can help again (and the owner can reply if it escalates again).
    if (
      conversation.status === "resolved" ||
      conversation.status === "closed"
    ) {
      await chatService.setConversationStatus(conversationId, "active");
    }

    const resolveActiveAiService = async () => {
      if (!resolveAiService) return aiService;
      try {
        return (await resolveAiService(domain)) ?? aiService;
      } catch (error) {
        logger.error(
          { err: error, domain: domain.slug },
          "byo_ai_config_failed",
        );
        return aiService;
      }
    };

    // These reads are independent. Starting them together removes several
    // round trips from the critical path before the model gets a prompt.
    const [context, catalog, bookingConfig, activeAiService] = await Promise.all([
      chatService.contextMessages(conversationId),
      chatService.getProductCatalog(domain.id),
      chatService.getBookingConfig(domain.id),
      resolveActiveAiService(),
    ]);

    if (!activeAiService.isConfigured) {
      logger.error({ domain: domain.slug }, "ai_not_configured");
      return jsonError(
        503,
        "AI_NOT_CONFIGURED",
        "AI is not configured for this deployment",
      );
    }

    const toolExecutor = createToolExecutor({
      db,
      domain,
      agentId: agent.id,
      conversationId,
      chatService,
      portalService,
      knowledgeService,
      logger,
    });

    // Composer "Deep search" toggle. Undefined means true, so an older widget
    // that omits the field behaves exactly as before.
    const deepSearchEnabled = body.deepSearch !== false;
    const agentTools = (agent.tools ?? []) as AgentToolName[];
    let enabledTools: AgentToolName[] | undefined = deepSearchEnabled
      ? agentTools
      : agentTools.filter((tool) => tool !== "answer_knowledge");

    if (enabledTools.length === 0) {
      // Knowledge is off and the agent has no other tools. Normalise to
      // undefined rather than sending [] — streamChat currently treats an empty
      // array as "no tools", but relying on that is fragile if the filter logic
      // ever changes.
      enabledTools = undefined;
    }

    // The prompt must describe the tools this turn can actually call. With
    // deep search off, answer_knowledge is filtered out.
    const promptAgent = { ...agent, tools: enabledTools ?? [] };

    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        const send = (payload: unknown) =>
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
          );

        let fullReply = "";
        const abortController = new AbortController();
        const abortTimer = setTimeout(() => abortController.abort(), 60_000);
        try {
          for await (const event of activeAiService.streamChat({
            systemPrompt: systemPromptFor(domain, promptAgent, catalog, bookingConfig),
            messages: context,
            tools: enabledTools as AgentToolName[] | undefined,
            executeTool: toolExecutor,
            ...(agent.temperature !== null
              ? { temperature: agent.temperature }
              : {}),
            signal: abortController.signal,
          })) {
            if (event.type === "text") {
              fullReply += event.delta!;
              send(event);
            } else if (event.type === "tool" || event.type === "escalate") {
              send(event);
            }
          }

          const assistantMessage = await chatService.appendMessage(
            conversationId,
            {
              role: "assistant",
              content: fullReply,
              metadata: JSON.stringify({ streamed: true }),
            },
          );
          if (!assistantMessage) {
            throw new Error("Failed to persist assistant message");
          }

          // Use the visitor message time, not the assistant's. An owner can
          // reply while the AI is streaming, and that reply must not fall
          // behind the cursor when this turn finishes.
          send({
            type: "done",
            conversationId,
            cursor: visitorMessage.createdAt.toISOString(),
          });
          logger.info({ conversationId, chars: fullReply.length }, "chat_completed");
        } catch (error) {
          logger.error({ err: error }, "chat_stream_failed");
          send({
            type: "error",
            code: isAiModelUnavailableError(error) ? "AI_MODEL_UNAVAILABLE" : "AI_ERROR",
            message: customerFacingAiErrorMessage(error),
            cursor: visitorMessage.createdAt.toISOString(),
          });
        } finally {
          clearTimeout(abortTimer);
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        connection: "keep-alive",
        ...CORS_HEADERS,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "chat_request_failed");
    if (error instanceof ConversationServiceError) {
      return jsonError(error.status, error.code, error.message);
    }
    if (error instanceof PlanLimitError) {
      return jsonError(error.status, error.code, error.message);
    }
    return jsonError(500, "INTERNAL_ERROR", "Something went wrong");
  }
}

/** GET /api/chat config — returns domain + agent info (no conversationId). */
export async function handleChatConfig(
  chatService: ChatService,
  request: Request,
  handlerDeps: {
    logger: Logger;
  },
) {
  const { logger } = handlerDeps;
  const secret = request.headers.get("x-embed-secret");
  if (!secret) return jsonError(401, "MISSING_SECRET", "Missing embed secret");

  try {
    const domain = await chatService.resolveDomainBySecret(secret);
    const agent = await chatService.defaultAgentForDomain(domain.id);
    const businessTypeConfig = getBusinessTypeConfig(domain.businessType);
    return Response.json(
      {
        domain: { slug: domain.slug, logoUrl: domain.logoUrl },
        agent: agent
          ? {
              name: agent.name,
              description: agent.description,
            }
          : null,
        /**
         * Composer capabilities. Public to anyone holding the embed secret —
         * no secret or provider detail may appear here.
         *
         * `placeholders` rotates in the idle input, phrased for the domain's
         * industry so the visitor sees prompts the agent can actually answer.
         *
         * `knowledgeSearch` is true only when the agent has answer_knowledge
         * enabled; the widget hides the Deep search chip when it is false
         * rather than offering a toggle that would do nothing.
         */
        placeholders: businessTypeConfig.placeholders,
        knowledgeSearch: Boolean(
          agent?.tools?.includes("answer_knowledge"),
        ),
        /**
         * Saved places, already public business information. The widget
         * resolves location ids against this list; the model only sees ids and
         * labels in its prompt.
         */
        locations: resolveDomainLocations(domain.locations),
        /**
         * Which widget this domain uses. Normalised against the registry so a
         * row holding a retired id still reports something renderable. Useful
         * for native SDKs and for anything rendering the widget outside the
         * dashboard.
         */
        widgetVariant: clampWidgetVariantForPlan(
          planSchema.parse(domain.plan),
          domain.widgetVariant,
        ),
        /** Public capability flag; the identity key never appears here. */
        identifiedChatEnabled: Boolean(
          domain.identifiedChatEnabled &&
            planAllowsIdentifiedChat(planSchema.parse(domain.plan)),
        ),
        /**
         * Which chat trigger opens the chat. Resolved so a row holding a
         * retired id still reports something renderable; `default` means the
         * launcher built into this widget variant's own markup.
         */
        chatTrigger: resolveChatTrigger(domain.chatTrigger),
        /**
         * Trigger customization (pill label, bubble icon source, tooltip text
         * and visibility), defaults filled in — never missing a key.
         */
        chatTriggerConfig: resolveChatTriggerConfig(
          domain.chatTriggerConfig,
        ),
        /**
         * Active product catalog for the widget's recommendation cards.
         * Public to anyone holding the embed secret — pricing is already sent
         * to the model, so exposing it to the shell is no extra signal.
         */
        products: (await chatService.getProductCatalog(domain.id)).map(
          (product) => ({
            name: product.name,
            priceCents: product.priceCents,
            currency: product.currency,
            imageUrl: product.imageUrl,
            productUrl: product.productUrl,
            description: product.description,
          }),
        ),
      },
      { headers: CORS_HEADERS },
    );
  } catch (error) {
    if (error instanceof ConversationServiceError) {
      return jsonError(error.status, error.code, error.message);
    }
    logger.error({ err: error }, "chat_config_failed");
    return jsonError(500, "INTERNAL_ERROR", "Something went wrong");
  }
}

/** GET /api/chat history — message history or delta stream. */
export async function handleChatHistory(
  chatService: ChatService,
  request: Request,
  handlerDeps: {
    authService: { getSession: (headers: Headers) => Promise<{ user: { id: string } } | null> };
    logger: Logger;
  },
) {
  const { authService, logger } = handlerDeps;
  const secret = request.headers.get("x-embed-secret");
  const url = new URL(request.url);
  const conversationId = url.searchParams.get("conversationId");

  const sinceRaw = url.searchParams.get("since");
  const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw))
    ? new Date(sinceRaw)
    : null;

  const emptyHistory = () =>
    Response.json(
      {
        conversationId: null,
        mode: "visitor",
        conversation: null,
        serverTime: new Date().toISOString(),
        messages: [],
      },
      { headers: CORS_HEADERS },
    );

  try {
    let resolvedId: string;
    let conversation: { id: string; status: string } | null;
    let senderFilter: "owner" | undefined;
    let mode: "visitor" | "owner";

    if (secret) {
      const domain = await chatService.resolveDomainBySecret(secret);
      const identity = await resolveChatIdentity(chatService, request, domain);
      if (identity.kind === "error") return identity.response;

      if (identity.kind === "identified") {
        conversation = conversationId
          ? await chatService.getConversationForEndUser(
              conversationId,
              domain.id,
              identity.endUser.id,
            )
          : await chatService.findOpenConversationForEndUser(
              domain.id,
              identity.endUser.id,
            );
      } else {
        if (!conversationId) {
          return jsonError(
            401,
            "IDENTITY_REQUIRED",
            "Sign in to see your conversation history",
          );
        }
        conversation = await getConversationForAnonymousCaller(
          chatService,
          conversationId,
          domain.id,
        );
      }

      if (!conversation) return emptyHistory();
      resolvedId = conversation.id;
      mode = "visitor";
      senderFilter = "owner";
    } else {
      const session = await authService.getSession(request.headers);
      if (!session?.user) {
        return jsonError(401, "UNAUTHORIZED", "Sign in to view conversations");
      }
      if (!conversationId) {
        return jsonError(
          400,
          "MISSING_CONVERSATION",
          "conversationId is required",
        );
      }
      conversation = await chatService.getConversationForMember(
        conversationId,
        session.user.id,
      );
      resolvedId = conversation.id;
      mode = "owner";
    }

    if (since) {
      if (url.searchParams.get("stream") === "1") {
        return chatService.streamDelta(resolvedId, since, senderFilter);
      }
      const messages = await chatService.listMessagesSince(
        resolvedId,
        since,
        senderFilter,
      );
      return Response.json(
        {
          conversationId: resolvedId,
          mode,
          conversation,
          serverTime: new Date().toISOString(),
          messages,
        },
        { headers: CORS_HEADERS },
      );
    }

    const messages = await chatService.listMessages(resolvedId);
    return Response.json(
      {
        conversationId: resolvedId,
        mode,
        conversation,
        serverTime: new Date().toISOString(),
        messages,
      },
      { headers: CORS_HEADERS },
    );
  } catch (error) {
    if (error instanceof ConversationServiceError) {
      return jsonError(error.status, error.code, error.message);
    }
    logger.error({ err: error }, "chat_history_failed");
    return jsonError(500, "INTERNAL_ERROR", "Something went wrong");
  }
}
