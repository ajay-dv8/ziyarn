import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ConversationServiceError,
  handleChatConfig,
  handleChatEscalate,
  handleChatHistory,
  handleChatPost,
  type ChatService,
} from "@repo/api/chat/server";
import {
  IDENTITY_PASS_TTL_SECONDS,
  signIdentityPass,
} from "@repo/api/identity/token";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_DOMAIN_ID = "99999999-9999-4999-8999-999999999999";
const END_USER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_END_USER_ID = "33333333-3333-4333-8333-333333333333";
const AGENT_ID = "44444444-4444-4444-8444-444444444444";
const CONVERSATION_ID = "55555555-5555-4555-8555-555555555555";
const TEST_SECRET = "identity-test-secret-0123456789abcdef";

beforeEach(() => {
  vi.stubEnv("IDENTITY_TOKEN_SECRET", TEST_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const logger = { info: vi.fn(), error: vi.fn() };

function domain(overrides: Record<string, unknown> = {}) {
  return {
    id: DOMAIN_ID,
    workspaceId: "66666666-6666-4666-8666-666666666666",
    slug: "demo",
    name: "Demo",
    logoUrl: null,
    plan: "pro",
    businessType: "ecommerce",
    identifiedChatEnabled: true,
    widgetVariant: "classic",
    chatTrigger: "default",
    chatTriggerConfig: null,
    locations: null,
    ...overrides,
  };
}

function conversation(overrides: Record<string, unknown> = {}) {
  return {
    id: CONVERSATION_ID,
    status: "escalated",
    endUserId: END_USER_ID,
    ...overrides,
  };
}

function pass(
  endUserId = END_USER_ID,
  domainId = DOMAIN_ID,
  now = Date.now(),
) {
  return signIdentityPass({ domainId, endUserId, now });
}

function chatRequest(
  path: string,
  init: { method?: string; body?: unknown; token?: string | null } = {},
) {
  const headers = new Headers({
    "content-type": "application/json",
    "x-embed-secret": "secret",
  });
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  return new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
}

function createService(overrides: Record<string, unknown> = {}) {
  const base = {
    resolveDomainBySecret: vi.fn(async () => domain()),
    getEndUser: vi.fn(async (id: string) =>
      id === END_USER_ID || id === OTHER_END_USER_ID ? { id } : null,
    ),
    defaultAgentForDomain: vi.fn(async () => ({ id: AGENT_ID })),
    countDomainConversationsToday: vi.fn(async () => 0),
    findOrCreateConversationForEndUser: vi.fn(async () => conversation()),
    findOrCreateConversation: vi.fn(async () => conversation()),
    appendMessage: vi.fn(async () => ({
      id: "77777777-7777-4777-8777-777777777777",
      createdAt: new Date(),
    })),
    getConversationForEndUser: vi.fn(async () => conversation()),
    getConversationForDomain: vi.fn(async () =>
      conversation({ endUserId: null }),
    ),
    findOpenConversationForEndUser: vi.fn(async () => null),
    listMessages: vi.fn(async () => []),
    listMessagesSince: vi.fn(async () => []),
    streamDelta: vi.fn(() => new Response(null)),
    getProductCatalog: vi.fn(async () => []),
    ...overrides,
  };
  return base as unknown as ChatService;
}

const authService = { getSession: vi.fn(async () => null) };

describe("identified chat send", () => {
  it("uses the end-user rate key and creates the scoped conversation", async () => {
    const service = createService();
    const rateLimiter = { check: vi.fn(() => true) };

    const response = await handleChatPost(
      service,
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        token: pass(),
        body: { message: "Hello", visitorId: "visitor-123" },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: rateLimiter,
        logger,
      },
    );

    expect(rateLimiter.check).toHaveBeenCalledWith(
      `chat:${DOMAIN_ID}:user:${END_USER_ID}`,
    );
    expect(service.findOrCreateConversationForEndUser).toHaveBeenCalledWith({
      domainId: DOMAIN_ID,
      endUserId: END_USER_ID,
      agentId: AGENT_ID,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"escalated":true');
  });

  it("cannot send to another customer's conversation", async () => {
    const service = createService({
      getConversationForEndUser: vi.fn(async () => {
        throw new ConversationServiceError(404, "NOT_FOUND", "Not found");
      }),
    });

    const response = await handleChatPost(
      service,
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        token: pass(OTHER_END_USER_ID),
        body: {
          message: "Hello",
          visitorId: "visitor-123",
          conversationId: CONVERSATION_ID,
        },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: { check: () => true },
        logger,
      },
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "NOT_FOUND" },
    });
  });

  it("rejects an expired pass before touching the conversation", async () => {
    const service = createService();

    const response = await handleChatPost(
      service,
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        token: pass(
          END_USER_ID,
          DOMAIN_ID,
          Date.now() - (IDENTITY_PASS_TTL_SECONDS + 1) * 1000,
        ),
        body: { message: "Hello", visitorId: "visitor-123" },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: { check: () => true },
        logger,
      },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "IDENTITY_EXPIRED" },
    });
    expect(service.getConversationForEndUser).not.toHaveBeenCalled();
  });

  it("rejects a pass for another domain", async () => {
    const response = await handleChatPost(
      createService(),
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        token: pass(END_USER_ID, OTHER_DOMAIN_ID),
        body: { message: "Hello", visitorId: "visitor-123" },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: { check: () => true },
        logger,
      },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "INVALID_IDENTITY_TOKEN" },
    });
  });

  it("does not let an anonymous caller send to an identified conversation", async () => {
    const service = createService({
      getConversationForDomain: vi.fn(async () => conversation()),
    });

    const response = await handleChatPost(
      service,
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        body: {
          message: "Hello",
          visitorId: "visitor-123",
          conversationId: CONVERSATION_ID,
        },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: { check: () => true },
        logger,
      },
    );

    expect(response.status).toBe(404);
    expect(service.appendMessage).not.toHaveBeenCalled();
  });

  it("rejects a valid pass after a downgrade", async () => {
    const service = createService({
      resolveDomainBySecret: vi.fn(async () => domain({ plan: "free" })),
    });

    const response = await handleChatPost(
      service,
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        token: pass(),
        body: { message: "Hello", visitorId: "visitor-123" },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: { check: () => true },
        logger,
      },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "IDENTIFIED_CHAT_DISABLED" },
    });
  });

  it("rejects every identified request when the toggle is off", async () => {
    const service = createService({
      resolveDomainBySecret: vi.fn(async () =>
        domain({ identifiedChatEnabled: false }),
      ),
    });

    const response = await handleChatPost(
      service,
      {} as never,
      chatRequest("/api/chat", {
        method: "POST",
        token: pass(),
        body: { message: "Hello", visitorId: "visitor-123" },
      }),
      {
        aiService: {} as never,
        portalService: {} as never,
        knowledgeService: {} as never,
        chatRateLimiter: { check: () => true },
        logger,
      },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "IDENTIFIED_CHAT_DISABLED" },
    });
  });
});

describe("identified chat history", () => {
  it("finds the open conversation without a conversation id", async () => {
    const service = createService({
      findOpenConversationForEndUser: vi.fn(async () => conversation()),
    });

    const response = await handleChatHistory(
      service,
      chatRequest("/api/chat?history=1", { token: pass() }),
      { authService, logger },
    );

    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body.conversationId).toBe(CONVERSATION_ID);
    expect(service.findOpenConversationForEndUser).toHaveBeenCalledWith(
      DOMAIN_ID,
      END_USER_ID,
    );
  });

  it("returns an empty history when there is no open conversation", async () => {
    const response = await handleChatHistory(
      createService(),
      chatRequest("/api/chat?history=1", { token: pass() }),
      { authService, logger },
    );

    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      conversationId: null,
      conversation: null,
      messages: [],
    });
  });

  it("does not let an anonymous caller read an identified conversation", async () => {
    const service = createService({
      getConversationForDomain: vi.fn(async () => conversation()),
    });

    const response = await handleChatHistory(
      service,
      chatRequest(`/api/chat?conversationId=${CONVERSATION_ID}`),
      { authService, logger },
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "NOT_FOUND" },
    });
  });

  it("does not let another customer read the conversation", async () => {
    const service = createService({
      getConversationForEndUser: vi.fn(async () => {
        throw new ConversationServiceError(404, "NOT_FOUND", "Not found");
      }),
    });

    const response = await handleChatHistory(
      service,
      chatRequest(`/api/chat?conversationId=${CONVERSATION_ID}`, {
        token: pass(OTHER_END_USER_ID),
      }),
      { authService, logger },
    );

    expect(response.status).toBe(404);
  });

  it("does not let an anonymous caller stream an identified conversation", async () => {
    const service = createService({
      getConversationForDomain: vi.fn(async () => conversation()),
    });

    const response = await handleChatHistory(
      service,
      chatRequest(
        `/api/chat?conversationId=${CONVERSATION_ID}&stream=1`,
      ),
      { authService, logger },
    );

    expect(response.status).toBe(404);
    expect(service.streamDelta).not.toHaveBeenCalled();
  });

  it("streams only the signed-in customer's own conversation", async () => {
    const service = createService();

    const response = await handleChatHistory(
      service,
      chatRequest(
        `/api/chat?conversationId=${CONVERSATION_ID}&stream=1&since=2026-01-01T00:00:00.000Z`,
        { token: pass() },
      ),
      { authService, logger },
    );

    expect(response.status).toBe(200);
    expect(service.getConversationForEndUser).toHaveBeenCalledWith(
      CONVERSATION_ID,
      DOMAIN_ID,
      END_USER_ID,
    );
    expect(service.streamDelta).toHaveBeenCalledWith(
      CONVERSATION_ID,
      expect.any(Date),
      "owner",
    );
  });

  it("keeps anonymous history working", async () => {
    const service = createService({
      listMessages: vi.fn(async () => [{ id: "message-1" }]),
    });

    const response = await handleChatHistory(
      service,
      chatRequest(`/api/chat?conversationId=${CONVERSATION_ID}`),
      { authService, logger },
    );

    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      conversationId: CONVERSATION_ID,
      mode: "visitor",
    });
    expect(body.messages).toHaveLength(1);
  });

  it("requires identity for history=1 without a pass", async () => {
    const response = await handleChatHistory(
      createService(),
      chatRequest("/api/chat?history=1"),
      { authService, logger },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "IDENTITY_REQUIRED" },
    });
  });
});

describe("identified escalation", () => {
  it("does not let an anonymous caller escalate another customer's chat", async () => {
    const service = createService({
      getConversationForDomain: vi.fn(async () => conversation()),
    });

    const response = await handleChatEscalate(
      chatRequest("/api/chat/escalate", {
        method: "POST",
        body: { conversationId: CONVERSATION_ID },
      }),
      { db: {} as never, chatService: service, logger },
    );

    expect(response.status).toBe(404);
  });
});

describe("config capability", () => {
  it("reports the effective toggle without exposing the key", async () => {
    const response = await handleChatConfig(
      createService(),
      chatRequest("/api/chat"),
      { logger },
    );

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.identifiedChatEnabled).toBe(true);
    expect(JSON.stringify(body)).not.toContain("identityKey");
  });

  it("reports false on a plan that no longer includes the feature", async () => {
    const service = createService({
      resolveDomainBySecret: vi.fn(async () => domain({ plan: "free" })),
    });

    const response = await handleChatConfig(
      service,
      chatRequest("/api/chat"),
      { logger },
    );

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.identifiedChatEnabled).toBe(false);
  });
});
