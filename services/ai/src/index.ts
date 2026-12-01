import OpenAI from "openai";

export const AGENT_TOOLS = [
  "capture_email",
  "book_appointment",
  "create_payment",
  "sell_product",
  "escalate",
  "answer_knowledge",
] as const;

export type AgentToolName = (typeof AGENT_TOOLS)[number];

export type AiProviderConfig = {
  apiKey: string;
  baseURL: string;
  model: string;
};

export type EmbedProviderConfig = AiProviderConfig & {
  dimensions: number;
};

export type ChatTurn = {
  role: "user" | "assistant";
  content: string;
};

export type ToolExecutor = (
  name: AgentToolName,
  args: Record<string, unknown>,
) => Promise<string>;

export type AiStreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; name: AgentToolName; args: Record<string, unknown> }
  | { type: "escalate" };

/**
 * True when a provider error means the configured chat model cannot serve the
 * visitor right now — the model is unavailable for the current tier, is missing,
 * or the quota/token allowance is exhausted. These errors drive the automatic
 * model fallback and, once every model is spent, the handoff to a human agent.
 */
export function isAiModelUnavailableError(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  const statusCode = typeof status === "number" ? status : undefined;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const normalized = message.toLowerCase();
  const quotaExhausted =
    statusCode === 429 ||
    normalized.includes("quota") ||
    normalized.includes("rate limit") ||
    normalized.includes("exceeded");
  const modelUnavailable =
    statusCode === 404 ||
    statusCode === 410 ||
    normalized.includes("unavailable for free") ||
    normalized.includes("paid version") ||
    normalized.includes("use this slug") ||
    normalized.includes("model not found") ||
    normalized.includes("model_not_found") ||
    normalized.includes("no such model") ||
    normalized.includes("model is unavailable");
  return quotaExhausted || modelUnavailable;
}

const toolParameters = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object" as const,
  properties,
  required,
});

// Tool Description Prompts
// Each tool has a description that acts as a behavioral instruction to the LLM
const TOOL_DEFINITIONS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  // // Tool definition and prompt for email capturing
  {
    type: "function",
    function: {
      name: "capture_email",
      description:
        "Capture the visitor's email when they want a quote, a callback, or info sent to them. Use it exactly once per need. Include answers to the business's filter questions (from the system prompt) when they have been collected.",
      parameters: toolParameters(
        {
          email: { type: "string", description: "The visitor's email address" },
          name: {
            type: "string",
            description: "The visitor's name, if they shared it",
          },
          purpose: {
            type: "string",
            enum: ["quote", "callback", "info", "other"],
            description: "Why the email is being captured",
          },
          answers: {
            type: "array",
            description: "Answers to the business's filter questions, if any were asked",
            items: {
              type: "object",
              properties: {
                question: { type: "string" },
                answer: { type: "string" },
              },
              required: ["question", "answer"],
            },
          },
        },
        ["email", "purpose"],
      ),
    },
  },

  // Tool definition and prompt for booking
  {
    type: "function",
    function: {
      name: "book_appointment",
      description:
        "Book an appointment/meeting with the visitor. Collect the preferred date and time before calling.",
      parameters: toolParameters(
        {
          date: { type: "string", description: "Preferred date, YYYY-MM-DD" },
          time: { type: "string", description: "Preferred time, HH:MM (24h)" },
          topic: { type: "string", description: "Optional meeting topic" },
        },
        ["date", "time"],
      ),
    },
  },
  // Tool definition and prompt for payment creation
  {
    type: "function",
    function: {
      name: "create_payment",
      description:
        "Create a payment request for a product or service the visitor agreed to buy.",
      parameters: toolParameters(
        {
          amount: { type: "number", description: "Amount to charge" },
          currency: {
            type: "string",
            enum: ["USD", "EUR", "GBP"],
            description: "ISO currency code",
          },
          description: { type: "string", description: "What is being paid for" },
        },
        ["amount", "currency"],
      ),
    },
  },

  // Tool definition and prompt for product sales
  {
    type: "function",
    function: {
      name: "sell_product",
      description:
        "Sell an item already in the business's product catalog once the visitor agrees to buy it. The catalog (names + prices) is listed in the system prompt; never invent a product that is not there. Call create_payment instead for custom/one-off amounts not in the catalog. Use it when the visitor asks for recommendations or wants to see a recommended product: the widget renders the call as a product card with the product image, name, and price.",
      parameters: toolParameters(
        {
          product: {
            type: "string",
            description: "Name of the catalog product the visitor wants to buy",
          },
          quantity: {
            type: "number",
            description: "Optional quantity, defaults to 1",
          },
        },
        ["product"],
      ),
    },
  },
  // Tool definition and prompt for escalating chat to human agent
  {
    type: "function",
    function: {
      name: "escalate",
      description:
        "Escalate the conversation to a human agent when the visitor asks for a human, is frustrated, or the request is out of scope.",
      parameters: toolParameters({}, []),
    },
  },

  // Tool definition and prompt for answering questions about organisation
  {
    type: "function",
    function: {
      name: "answer_knowledge",
      description:
        "Answer a question from the business's knowledge base. Call it whenever the visitor asks about products, pricing, policies or anything factual about the business.",
      parameters: toolParameters(
        { query: { type: "string", description: "The question to look up" } },
        ["query"],
      ),
    },
  },
];

const MAX_TOOL_ROUNDS = 3;
const MAX_REPLY_TOKENS = 400;
const FIRST_TOKEN_TIMEOUT_MS = 12_000;

type StreamInput = {
  systemPrompt: string;
  messages: ChatTurn[];
  tools?: AgentToolName[];
  executeTool: ToolExecutor;
  temperature?: number;
  signal?: AbortSignal;
  /** Called once when the provider starts returning a stream. */
  onFirstChunk?: () => void;
};

async function* streamWith(
  client: OpenAI,
  model: string,
  input: StreamInput,
): AsyncGenerator<AiStreamEvent> {
  const enabledTools =
    input.tools && input.tools.length > 0
      ? TOOL_DEFINITIONS.filter(
          (def) =>
            def.type === "function" &&
            input.tools!.includes(def.function.name as AgentToolName),
        )
      : [];

  const history: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: input.systemPrompt },
    ...input.messages.map((turn) => ({ ...turn })),
  ];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const stream = await client.chat.completions.create(
      {
        model,
        messages: history,
        max_tokens: MAX_REPLY_TOKENS,
        ...(enabledTools.length > 0 ? { tools: enabledTools } : {}),
        ...(input.temperature !== undefined
          ? { temperature: input.temperature }
          : {}),
        stream: true,
      },
      { signal: input.signal },
    );

    let content = "";
    let started = false;
    const entries: {
      id: string;
      name: string;
      args: string;
      thoughtSignature?: string;
    }[] = [];
    const entryByIndex = new Map<number, (typeof entries)[number]>();

    for await (const chunk of stream) {
      if (!started) {
        started = true;
        input.onFirstChunk?.();
      }
      const delta = chunk.choices[0]?.delta;
      if (delta?.content) {
        content += delta.content;
        yield { type: "text", delta: delta.content };
      }
      for (const toolCall of delta?.tool_calls ?? []) {
        let entry = entryByIndex.get(toolCall.index);
        if (
          !entry ||
          (toolCall.id && entry.id && toolCall.id !== entry.id)
        ) {
          entry = { id: "", name: "", args: "" };
          entryByIndex.set(toolCall.index, entry);
          entries.push(entry);
        }
        // Providers differ: OpenAI fragments both name and args across chunks
        // for one call (append), Gemini repeats the full name+id per chunk and
        // may emit several calls all under the same index (never re-append an
        // already-seen full name, and rotate on a new id above).
        if (toolCall.id) entry.id = toolCall.id;
        if (toolCall.function?.name) {
          const name = toolCall.function.name;
          if (!entry.name.endsWith(name)) entry.name += name;
        }
        if (toolCall.function?.arguments) {
          entry.args += toolCall.function.arguments;
        }
        const extra = (toolCall as { extra_content?: { google?: { thought_signature?: string } } }).extra_content;
        if (extra?.google?.thought_signature) {
          entry.thoughtSignature = extra.google.thought_signature;
        }
      }
    }

    const callList = entries;

    if (content) {
      history.push({ role: "assistant", content });
    }

    if (callList.length === 0) return;

    history.push({
      role: "assistant",
      content: content || null,
      tool_calls: callList.map((toolCall) => ({
        id: toolCall.id,
        type: "function" as const,
        function: { name: toolCall.name, arguments: toolCall.args || "{}" },
        ...(toolCall.thoughtSignature
          ? {
              extra_content: {
                google: { thought_signature: toolCall.thoughtSignature },
              },
            }
          : {}),
      })) as OpenAI.Chat.Completions.ChatCompletionMessageToolCall[],
    });

    for (const call of callList) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.args || "{}");
      } catch {
        args = {};
      }
      const name = call.name as AgentToolName;
      const result = await input.executeTool(name, args);
      history.push({
        role: "tool",
        name,
        tool_call_id: call.id,
        content: result,
      } as OpenAI.Chat.Completions.ChatCompletionMessageParam);
      yield { type: "tool", name, args };
      if (name === "escalate") {
        yield { type: "escalate" };
      }
    }
  }
}

/**
 * Builds the embeddings client used by both the platform model and BYO
 * embedding configs. Kept separate so the knowledge re-index path can embed
 * without constructing a chat client.
 */
export function createEmbedder(config: EmbedProviderConfig) {
  const client = config.apiKey
    ? new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL })
    : null;

  return {
    isConfigured: client !== null,
    model: config.model,

    /**
     * Embeds texts with the configured model. Returns one vector per input,
     * each with `config.dimensions` components.
     */
    embed: async (texts: string[]): Promise<number[][]> => {
      if (!client) {
        throw new Error("AI service is not configured (missing API key)");
      }
      if (texts.length === 0) return [];
      const response = await client.embeddings.create({
        model: config.model,
        input: texts,
        dimensions: config.dimensions,
      });
      return response.data.map((item) => item.embedding);
    },
  };
}

export function createAiService(opts: {
  chat: AiProviderConfig;
  fallback?: AiProviderConfig | null;
  embed: EmbedProviderConfig;
}) {
  const chatClient = opts.chat.apiKey
    ? new OpenAI({ apiKey: opts.chat.apiKey, baseURL: opts.chat.baseURL })
    : null;
  const fallbackClient = opts.fallback?.apiKey
    ? new OpenAI({
        apiKey: opts.fallback.apiKey,
        baseURL: opts.fallback.baseURL,
      })
    : null;
  const embedder = createEmbedder(opts.embed);

  const chatModels: Array<{ client: OpenAI; model: string }> = [];
  if (chatClient) chatModels.push({ client: chatClient, model: opts.chat.model });
  if (fallbackClient) {
    chatModels.push({
      client: fallbackClient,
      model: opts.fallback!.model,
    });
  }

  return {
    isConfigured: chatClient !== null && embedder.isConfigured,

    embeddingModel: embedder.model,
    embeddingDimensions: opts.embed.dimensions,

    embed: embedder.embed,

    /**
     * Streams an assistant reply with tool calling. Text deltas are yielded as
     * `text` events; completed tool invocations as `tool` events; escalation
     * additionally as an `escalate` event. Falls back to the secondary chat
     * provider if the primary fails before any event was yielded.
     */
    async *streamChat(
      input: StreamInput,
    ): AsyncGenerator<AiStreamEvent> {
      if (chatModels.length === 0) {
        throw new Error("AI service is not configured (missing API key)");
      }
      let lastError: unknown = null;
      for (const { client, model } of chatModels) {
        let yielded = false;
        const attempt = new AbortController();
        const forwardAbort = () => attempt.abort();
        if (input.signal?.aborted) {
          attempt.abort();
        } else {
          input.signal?.addEventListener("abort", forwardAbort, {
            once: true,
          });
        }
        let firstTokenTimer: ReturnType<typeof setTimeout> | null = setTimeout(
          () => {
            if (!yielded) attempt.abort();
          },
          FIRST_TOKEN_TIMEOUT_MS,
        );
        const clearFirstTokenTimer = () => {
          if (!firstTokenTimer) return;
          clearTimeout(firstTokenTimer);
          firstTokenTimer = null;
        };

        try {
          for await (const event of streamWith(client, model, {
            ...input,
            signal: attempt.signal,
            onFirstChunk: clearFirstTokenTimer,
          })) {
            if (!yielded) {
              yielded = true;
              clearFirstTokenTimer();
            }
            yield event;
          }
          return;
        } catch (error) {
          lastError = error;
          if (input.signal?.aborted) throw error;
          const last = chatModels[chatModels.length - 1];
          if (yielded || !last || last.client === client) {
            throw error;
          }
          console.warn({ model }, "ai_model_fallback");
        } finally {
          clearFirstTokenTimer();
          input.signal?.removeEventListener("abort", forwardAbort);
        }
      }
      throw lastError;
    },
  };
}

export type AiService = ReturnType<typeof createAiService>;

/**
 * One tiny non-streaming request, used by the dashboard's "Test connection"
 * button for BYO provider keys. Throws on any failure so the caller can show
 * the provider's message.
 */
export async function testAiProvider(config: AiProviderConfig): Promise<void> {
  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL });
  await client.chat.completions.create({
    model: config.model,
    messages: [{ role: "user", content: "Reply with OK." }],
    max_tokens: 8,
  });
}
