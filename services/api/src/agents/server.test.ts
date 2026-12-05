import { getTableName } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import { createAgentsService } from "@repo/api/agents/server";

const DOMAIN_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-1";

function createFakeDb(options: {
  agents?: Array<{ id: string; name: string }>;
  defaultAgentId?: string | null;
  role?: string | null;
}) {
  return {
    select() {
      return {
        from(table: unknown) {
          const tableName = getTableName(table as never);

          if (tableName === "domains") {
            return {
              leftJoin: () => ({
                where: () => ({
                  limit: async () => [
                    {
                      domain: { id: DOMAIN_ID, workspaceId: "workspace-1" },
                      role: options.role === undefined ? "owner" : options.role,
                    },
                  ],
                }),
              }),
            };
          }

          if (tableName === "agents") {
            return {
              where: () => ({
                orderBy: async () => options.agents ?? [],
              }),
            };
          }

          return {
            where: () => ({
              limit: async () =>
                options.defaultAgentId
                  ? [{ agentId: options.defaultAgentId }]
                  : [],
            }),
          };
        },
      };
    },
  };
}

function serviceFor(
  options: {
    agents?: Array<{ id: string; name: string }>;
    defaultAgentId?: string | null;
    role?: string | null;
  } = {},
) {
  return createAgentsService({
    db: createFakeDb(options) as never,
    getSession: vi.fn(async () => ({ user: { id: USER_ID } })),
  });
}

describe("listAgentsWithDefault", () => {
  it("returns agents and the stored widget agent", async () => {
    const agentRows = [
      { id: "agent-1", name: "One" },
      { id: "agent-2", name: "Two" },
    ];
    const service = serviceFor({
      agents: agentRows,
      defaultAgentId: "agent-2",
    });

    await expect(
      service.listAgentsWithDefault(DOMAIN_ID, new Headers()),
    ).resolves.toEqual({ agents: agentRows, defaultAgentId: "agent-2" });
  });

  it("returns a null default when none is stored", async () => {
    const agentRows = [{ id: "agent-1", name: "One" }];
    const service = serviceFor({ agents: agentRows, defaultAgentId: null });

    await expect(
      service.listAgentsWithDefault(DOMAIN_ID, new Headers()),
    ).resolves.toEqual({ agents: agentRows, defaultAgentId: null });
  });

  it("refuses non-members", async () => {
    const service = serviceFor({ role: null });

    await expect(
      service.listAgentsWithDefault(DOMAIN_ID, new Headers()),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  });
});
