export {
  createChatService,
  ConversationServiceError,
  CONTEXT_WINDOW_MESSAGES,
  CORS_HEADERS,
  jsonError,
  systemPromptFor,
  resolveChatIdentity,
  getConversationForAnonymousCaller,
  handleChatPost,
  handleChatConfig,
  handleChatHistory,
  escalateConversationToHuman,
  handleChatEscalate,
} from "@repo/api/chat/server";

export type { ChatService } from "@repo/api/chat/server";

export { createToolExecutor } from "@repo/api/chat/tool-executor";

export {
  appendMessageSchema,
  conversationIdParamSchema,
  conversationIdSchema,
  conversationListSchema,
  conversationStatusSchema,
  ownerReplySchema,
  sendMessageSchema,
  visitorIdSchema,
} from "@repo/api/chat/schemas";

export type {
  AppendMessageInput,
  ConversationIdInput,
  ConversationStatusInput,
  OwnerReplyInput,
  SendMessageInput,
} from "@repo/api/chat/schemas";
