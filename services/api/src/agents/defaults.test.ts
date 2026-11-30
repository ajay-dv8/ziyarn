import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_AGENT_NAME,
  DEFAULT_AGENT_TOOLS,
  createDefaultAgent,
} from "@repo/api/agents/defaults";

function createFakeDb() {
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = [];

  const db = {
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          inserts.push({ table: getTableName(table as never), values });
          return {
            returning: async () => [{ id: "agent-1", ...values }],
          };
        },
      };
    },
  };

  return { db: db as never, inserts };
}

describe("createDefaultAgent", () => {
  it("creates an Assistant with the default tools", async () => {
    const { db, inserts } = createFakeDb();

    await expect(createDefaultAgent(db, "domain-1")).resolves.toMatchObject({
      id: "agent-1",
      domainId: "domain-1",
      name: DEFAULT_AGENT_NAME,
    });

    expect(inserts).toEqual([
      {
        table: "agents",
        values: {
          domainId: "domain-1",
          name: "Assistant",
          tools: [...DEFAULT_AGENT_TOOLS],
        },
      },
    ]);
  });
});
