import { describe, expect, it, vi } from "vitest";

import {
  buildDeltaStream,
  conversationListTitle,
  createChatService,
  customerFacingAiErrorMessage,
  isUniqueViolation,
  mapConversationListRow,
  systemPromptFor,
  type ConversationListQueryRow,
} from "@repo/api/chat/server";

describe("customerFacingAiErrorMessage", () => {
  it("replaces a provider 429 with a calm retry message", () => {
    const providerError = Object.assign(
      new Error("429 status code (no body)"),
      { status: 429 },
    );

    const message = customerFacingAiErrorMessage(providerError);

    expect(message).toBe(
      "I'm a bit busy right now. Please try again in a moment.",
    );
    expect(message).not.toContain("429");
  });

  it("hides raw provider details for any other failure", () => {
    const message = customerFacingAiErrorMessage(
      new Error("Connection error."),
    );

    expect(message).toBe("I couldn't finish that reply. Please try again.");
    expect(message).not.toContain("Connection error");
  });

  it("never echoes the original message, even for non-Error throws", () => {
    expect(customerFacingAiErrorMessage("boom")).toBe(
      "I couldn't finish that reply. Please try again.",
    );
  });

  it("hides model unavailability and offers the human handoff instead", () => {
    const providerError = Object.assign(
      new Error(
        "404 This model is unavailable for free. The paid version is available now - use this slug instead: openai/gpt-oss-20b",
      ),
      { status: 404 },
    );

    const message = customerFacingAiErrorMessage(providerError);

    expect(message).not.toContain("unavailable for free");
    expect(message).not.toContain("gpt-oss-20b");
    expect(message).not.toContain("paid version");
    expect(message).toContain("human agent");
  });
});

describe("isUniqueViolation", () => {
  it("recognizes a direct and a wrapped Postgres 23505", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation({ cause: { code: "23505" } })).toBe(true);
  });

  it("ignores other errors", () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(new Error("boom"))).toBe(false);
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
  });
});

describe("countConversationsTodayForDomains", () => {
  it("returns 0 without querying when there are no domains", async () => {
    let selects = 0;
    const chatService = createChatService({
      db: {
        select() {
          selects += 1;
          throw new Error("unexpected query");
        },
      } as never,
    });

    await expect(
      chatService.countConversationsTodayForDomains([]),
    ).resolves.toBe(0);
    expect(selects).toBe(0);
  });

  it("returns the batched count", async () => {
    const chatService = createChatService({
      db: {
        select() {
          return {
            from() {
              return {
                innerJoin() {
                  return {
                    where: async () => [{ count: 12 }],
                  };
                },
              };
            },
          };
        },
      } as never,
    });

    await expect(
      chatService.countConversationsTodayForDomains([
        "domain-1",
        "domain-2",
      ]),
    ).resolves.toBe(12);
  });
});

describe("systemPromptFor", () => {
  it("tells the model a finished human handoff is over", () => {
    const prompt = systemPromptFor(
      { slug: "urban-plus-2", businessType: "ecommerce" },
      {
        name: "Urban+",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: null,
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).toContain("that handoff is over");
    expect(prompt).toContain("Never tell the visitor a human will reply");
  });

  it("tells the model to use only supplied source URLs", () => {
    const prompt = systemPromptFor(
      { slug: "urban-plus-2", businessType: "ecommerce" },
      {
        name: "Urban+",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: null,
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).toContain("Source URL");
    expect(prompt).toContain("Never invent, guess, or construct URLs");
    expect(prompt).toContain("domain slug");
  });

  it("tells the model to mark visitable places for map links", () => {
    const prompt = systemPromptFor(
      { slug: "urban-plus-2", businessType: "ecommerce" },
      {
        name: "Urban+",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: null,
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).toContain("[[location: 123 Example Street, City]]");
    expect(prompt).toContain("never guess or invent a location");
  });

  it("teaches exact saved-location tags when locations exist", () => {
    const prompt = systemPromptFor(
      {
        slug: "urban-plus-2",
        businessType: "ecommerce",
        locations: [
          {
            id: "loc_osu",
            label: "Osu branch",
            address: "12 Oxford Street, Osu, Accra",
            latitude: 5.5502,
            longitude: -0.2174,
            isPrimary: true,
          },
        ],
      },
      {
        name: "Urban+",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: null,
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).toContain(
      "[[location: loc_osu|12 Oxford Street, Osu, Accra]]",
    );
    expect(prompt).toContain("use that location's exact tag");
    expect(prompt).not.toContain("5.5502");
  });

  it("tells an agent with knowledge tools to search for unsaved locations", () => {
    const prompt = systemPromptFor(
      { slug: "henos-energy", businessType: "energy" },
      {
        name: "Henos Agent",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: ["answer_knowledge"],
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).toContain("call answer_knowledge");
    expect(prompt).toContain("Do not say you lack location information");
  });

  it("does not mention the knowledge fallback when the tool is disabled", () => {
    const prompt = systemPromptFor(
      { slug: "henos-energy", businessType: "energy" },
      {
        name: "Henos Agent",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: [],
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).not.toContain("call answer_knowledge");
  });

  it("falls back to the business default when the custom prompt is blank", () => {
    const prompt = systemPromptFor(
      { slug: "urban-plus-2", businessType: "ecommerce" },
      {
        name: "Urban+",
        description: null,
        instructions: null,
        systemPrompt: "   ",
        tools: null,
        filterQuestions: null,
      },
      [],
    );

    expect(prompt).toContain("friendly sales and support assistant");
  });

  it("includes a product page URL in the catalog line", () => {
    const prompt = systemPromptFor(
      { slug: "urban-plus-2", businessType: "ecommerce" },
      {
        name: "Urban+",
        description: null,
        instructions: null,
        systemPrompt: null,
        tools: null,
        filterQuestions: null,
      },
      [
        {
          name: "Tote bag",
          priceCents: 2500,
          currency: "ghs",
          productUrl: "https://www.urbanplusgh.com/products/tote",
        },
      ],
    );

    expect(prompt).toContain(
      "page: https://www.urbanplusgh.com/products/tote",
    );
  });
});

const baseConversation: ConversationListQueryRow["conversation"] = {
  id: "conversation-1",
  agentId: "agent-1",
  userId: null,
  endUserId: null,
  visitorId: "visitor-1",
  title: null,
  status: "active",
  ownerSeenAt: new Date("2026-01-01T00:00:00.000Z"),
  metadata: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

function conversationRow(
  overrides: Partial<ConversationListQueryRow> = {},
): ConversationListQueryRow {
  return {
    conversation: baseConversation,
    agentName: "Agent",
    domainSlug: "demo",
    domainName: "Demo",
    endUserName: null,
    endUserEmail: null,
    endUserExternalId: null,
    lastMessageContent: null,
    lastMessageSender: null,
    lastMessageCreatedAt: null,
    firstUserMessageContent: null,
    unreadCount: 0,
    ...overrides,
  };
}

describe("conversation list mapping", () => {
  it("keeps an explicit title, including an empty one", () => {
    expect(conversationListTitle("Support", "Hello")).toBe("Support");
    expect(conversationListTitle("", "Hello")).toBe("");
  });

  it("derives and truncates the title from the first user message", () => {
    expect(conversationListTitle(null, "Short question")).toBe(
      "Short question",
    );

    const longQuestion = "a".repeat(61);
    expect(conversationListTitle(null, longQuestion)).toBe(
      `${"a".repeat(60)}…`,
    );
    expect(conversationListTitle(null, "")).toBe("");
  });

  it("maps a conversation with no messages", () => {
    const row = mapConversationListRow(conversationRow());

    expect(row.title).toBeNull();
    expect(row.lastMessage).toBeNull();
    expect(row.unread).toBe(0);
  });

  it("does not derive a title from assistant messages", () => {
    const createdAt = new Date("2026-01-01T00:00:05.000Z");
    const row = mapConversationListRow(
      conversationRow({
        lastMessageContent: "Hello",
        lastMessageSender: "assistant",
        lastMessageCreatedAt: createdAt,
      }),
    );

    expect(row.title).toBeNull();
    expect(row.lastMessage?.sender).toBe("assistant");
  });

  it("maps the last message, title, and unread count", () => {
    const createdAt = new Date("2026-01-01T00:00:05.000Z");
    const row = mapConversationListRow(
      conversationRow({
        lastMessageContent: "Hi",
        lastMessageSender: "owner",
        lastMessageCreatedAt: createdAt,
        firstUserMessageContent: "Question",
        unreadCount: 2,
      }),
    );

    expect(row.title).toBe("Question");
    expect(row.lastMessage).toEqual({
      content: "Hi",
      sender: "owner",
      createdAt,
    });
    expect(row.unread).toBe(2);
  });

  it("keeps resolved conversations and an owner-only zero unread count", () => {
    const createdAt = new Date("2026-01-01T00:00:05.000Z");
    const row = mapConversationListRow(
      conversationRow({
        conversation: { ...baseConversation, status: "resolved" },
        lastMessageContent: "Done",
        lastMessageSender: "owner",
        lastMessageCreatedAt: createdAt,
        unreadCount: 0,
      }),
    );

    expect(row.status).toBe("resolved");
    expect(row.unread).toBe(0);
  });
});

describe("buildDeltaStream", () => {
  it("returns the last message timestamp as the cursor", async () => {
    const since = new Date("2026-01-01T00:00:00.000Z");
    const lastMessageAt = new Date("2026-01-01T00:00:05.000Z");

    const response = buildDeltaStream(
      async () => [{ id: "message-1", createdAt: lastMessageAt }],
      "conversation-1",
      since,
      "owner",
      { maxWaitMs: 1, intervalMs: 0 },
    );

    const body = await response.text();

    expect(body).toContain('"cursor":"2026-01-01T00:00:05.000Z"');
    expect(body).not.toContain('"serverTime"');
  });

  it("polls from the advanced cursor instead of the original since", async () => {
    const since = new Date("2026-01-01T00:00:00.000Z");
    const firstMessageAt = new Date("2026-01-01T00:00:05.000Z");
    const cursors: Date[] = [];

    const response = buildDeltaStream(
      async (_id, cursor) => {
        cursors.push(cursor);
        return cursors.length === 1
          ? [{ id: "message-1", createdAt: firstMessageAt }]
          : [];
      },
      "conversation-1",
      since,
      "owner",
      { maxWaitMs: 20, intervalMs: 1 },
    );

    await response.text();

    expect(cursors[0]).toEqual(since);
    expect(cursors[1]).toEqual(firstMessageAt);
  });

  it("delivers a new message that shares the cursor timestamp", async () => {
    const since = new Date("2026-01-01T00:00:00.000Z");
    const sharedAt = new Date("2026-01-01T00:00:05.000Z");
    let calls = 0;

    const response = buildDeltaStream(
      async () => {
        calls += 1;
        if (calls === 1) return [{ id: "message-1", createdAt: sharedAt }];
        if (calls === 2) {
          return [
            { id: "message-1", createdAt: sharedAt },
            { id: "message-2", createdAt: sharedAt },
          ];
        }
        return [];
      },
      "conversation-1",
      since,
      "owner",
      { maxWaitMs: 20, intervalMs: 1 },
    );

    const body = await response.text();

    expect((body.match(/"id":"message-1"/g) ?? [])).toHaveLength(1);
    expect((body.match(/"id":"message-2"/g) ?? [])).toHaveLength(1);
  });

  it("does not resend a message on later polls", async () => {
    let calls = 0;
    const response = buildDeltaStream(
      async () => {
        calls += 1;
        return [{ id: "message-1", createdAt: new Date() }];
      },
      "conversation-1",
      new Date(),
      "owner",
      { maxWaitMs: 30, intervalMs: 2 },
    );

    const body = await response.text();

    expect(calls).toBeGreaterThan(1);
    expect(body.match(/"type":"message"/g)).toHaveLength(1);
  });

  it("delivers a new message without closing the stream", async () => {
    let calls = 0;
    const first = new Date("2026-01-01T00:00:05.000Z");
    const second = new Date("2026-01-01T00:00:06.000Z");
    const response = buildDeltaStream(
      async () => {
        calls += 1;
        return calls === 1
          ? [{ id: "message-1", createdAt: first }]
          : [
              { id: "message-1", createdAt: first },
              { id: "message-2", createdAt: second },
            ];
      },
      "conversation-1",
      new Date("2026-01-01T00:00:00.000Z"),
      "owner",
      { maxWaitMs: 30, intervalMs: 2 },
    );

    const body = await response.text();

    expect((body.match(/"id":"message-1"/g) ?? [])).toHaveLength(1);
    expect((body.match(/"id":"message-2"/g) ?? [])).toHaveLength(1);
    expect(body).toContain('"cursor":"2026-01-01T00:00:06.000Z"');
  });

  it("wakes on a broker notification instead of waiting for the poll interval", async () => {
    let calls = 0;
    let waits = 0;
    const close = vi.fn();

    const response = buildDeltaStream(
      async () => {
        calls += 1;
        return calls === 2
          ? [{ id: "message-1", createdAt: new Date("2026-01-01T00:00:05.000Z") }]
          : [];
      },
      "conversation-1",
      new Date("2026-01-01T00:00:00.000Z"),
      "owner",
      {
        maxWaitMs: 30,
        // Long enough that polling alone would hang this test.
        intervalMs: 10_000,
        subscribe: () => ({
          wait: (timeoutMs) => {
            waits += 1;
            if (waits <= 2) return Promise.resolve();
            return new Promise((resolve) =>
              setTimeout(resolve, Math.min(timeoutMs, 1)),
            );
          },
          close,
        }),
      },
    );

    const body = await response.text();

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(body).toContain('"id":"message-1"');
    expect(close).toHaveBeenCalledOnce();
  });
});
