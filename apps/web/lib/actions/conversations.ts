"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { eq } from "drizzle-orm";

import {
  ConversationServiceError,
  conversationListSchema,
  conversationStatusSchema,
  ownerReplySchema,
} from "@repo/api/chat";
import { db } from "@repo/database";
import { leads } from "@repo/database/schema";
import { resolveActiveWorkspaceId } from "@repo/api/workspaces/active";

import { APP_ROUTES } from "@/constants/routes";
import { authService } from "@/services/auth-service";
import { chatService } from "@/services/chat-service";

import type { ActionResult } from "./domains";

function errorResult(error: unknown): Extract<ActionResult, { ok: false }> {
  if (error instanceof ConversationServiceError) {
    return { ok: false, error: error.message };
  }
  console.error("Unexpected server action error:", error);
  return { ok: false, error: "Something went wrong, please try again" };
}

async function requireSessionUser() {
  const session = await authService.getSession(await headers());
  if (!session?.user) {
    throw new ConversationServiceError(401, "UNAUTHORIZED", "Not signed in");
  }
  return session.user;
}

export async function replyToConversationAction(input: {
  conversationId: string;
  message: string;
}): Promise<
  ActionResult & {
    message?: {
      id: string;
      role: string;
      sender: "visitor" | "owner" | "assistant";
      content: string;
      createdAt: string;
    };
  }
> {
  const parsed = ownerReplySchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Please fix the highlighted fields",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  }

  try {
    const user = await requireSessionUser();
    const message = await chatService.appendOwnerMessage(
      parsed.data.conversationId,
      user.id,
      parsed.data.message,
    );
    revalidatePath(APP_ROUTES.DASHBOARD_CONVERSATIONS);
    return {
      ok: true,
      message: {
        id: message.id,
        role: message.role,
        sender: message.sender,
        content: message.content,
        createdAt: message.createdAt.toISOString(),
      },
    };
  } catch (error) {
    return errorResult(error);
  }
}

export async function listConversationsAction(
  input: { domainId?: string } = {},
): Promise<ActionResult & { conversations?: ConversationListRow[] }> {
  const parsed = conversationListSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid domain filter" };
  }

  try {
    const user = await requireSessionUser();
    const workspaceId = await resolveActiveWorkspaceId(db, await headers(), user.id);
    if (!workspaceId) return { ok: true, conversations: [] };

    const rows = await chatService.listConversationsForWorkspace(
      user.id,
      workspaceId,
      { domainId: parsed.data.domainId },
    );
    const conversations = rows.map((row) => ({
      id: row.id,
      status: row.status,
      agentName: row.agentName,
      domainSlug: row.domainSlug,
      domainName: row.domainName,
      visitorId: row.visitorId,
      endUserName: row.endUserName,
      endUserEmail: row.endUserEmail,
      endUserExternalId: row.endUserExternalId,
      title: row.title,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      ownerSeenAt: row.ownerSeenAt.toISOString(),
      unread: row.unread,
      lastMessage: row.lastMessage
        ? {
            content: row.lastMessage.content,
            sender: row.lastMessage.sender,
            createdAt: row.lastMessage.createdAt.toISOString(),
          }
        : null,
    }));
    return { ok: true, conversations };
  } catch (error) {
    return errorResult(error);
  }
}

export type ConversationListRow = {
  id: string;
  status: "active" | "escalated" | "resolved" | "closed";
  agentName: string | null;
  domainSlug: string;
  domainName: string;
  visitorId: string | null;
  endUserName: string | null;
  endUserEmail: string | null;
  endUserExternalId: string | null;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  ownerSeenAt: string;
  unread: number;
  lastMessage: {
    content: string;
    sender: "visitor" | "owner" | "assistant";
    createdAt: string;
  } | null;
};

export async function setConversationStatusAction(input: {
  id: string;
  status: "active" | "escalated" | "resolved" | "closed";
}): Promise<ActionResult> {
  const parsed = conversationStatusSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid conversation status" };
  }

  try {
    const user = await requireSessionUser();
    await chatService.setConversationStatusForMember(
      parsed.data.id,
      user.id,
      parsed.data.status,
    );
    revalidatePath(APP_ROUTES.DASHBOARD_CONVERSATIONS);
    return { ok: true };
  } catch (error) {
    return errorResult(error);
  }
}

export async function markConversationSeenAction(input: {
  conversationId: string;
}): Promise<ActionResult> {
  try {
    const user = await requireSessionUser();
    await chatService.markConversationSeen(input.conversationId, user.id);
    revalidatePath(APP_ROUTES.DASHBOARD_CONVERSATIONS);
    return { ok: true };
  } catch (error) {
    return errorResult(error);
  }
}

export type LeadInfo = {
  email: string | null;
  name: string | null;
  company: string | null;
  interest: string | null;
  answers: { question: string; answer: string }[] | null;
};

export async function getConversationLeadAction(input: {
  conversationId: string;
}): Promise<ActionResult & { lead?: LeadInfo | null }> {
  try {
    const user = await requireSessionUser();
    const conversation = await chatService.getConversationForMember(
      input.conversationId,
      user.id,
    );
    const rows = await db
      .select({
        email: leads.email,
        name: leads.name,
        company: leads.company,
        interest: leads.interest,
        answers: leads.answers,
      })
      .from(leads)
      .where(eq(leads.conversationId, conversation.id))
      .limit(1);
    const row = rows[0];
    if (!row) return { ok: true, lead: null };
    return {
      ok: true,
      lead: {
        email: row.email,
        name: row.name,
        company: row.company,
        interest: row.interest,
        answers: Array.isArray(row.answers)
          ? row.answers.filter(
              (a): a is { question: string; answer: string } =>
                typeof a === "object" &&
                a !== null &&
                typeof a.question === "string" &&
                typeof a.answer === "string",
            )
          : null,
      },
    };
  } catch (error) {
    return errorResult(error);
  }
}
