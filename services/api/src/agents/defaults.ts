import type { Database } from "@repo/database";
import { agents } from "@repo/database/schema";

export const DEFAULT_AGENT_NAME = "Assistant";

export const DEFAULT_AGENT_TOOLS = [
  "capture_email",
  "book_appointment",
  "create_payment",
  "sell_product",
  "escalate",
  "answer_knowledge",
] as const;

/** Creates the agent a brand-new domain needs before its owner configures one. */
export async function createDefaultAgent(db: Database, domainId: string) {
  const [created] = await db
    .insert(agents)
    .values({
      domainId,
      name: DEFAULT_AGENT_NAME,
      tools: [...DEFAULT_AGENT_TOOLS],
    })
    .returning();

  return created;
}
