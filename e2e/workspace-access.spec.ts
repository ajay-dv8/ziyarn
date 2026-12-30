import { randomUUID } from "node:crypto";

import { neon } from "@neondatabase/serverless";
import { expect, test } from "@playwright/test";
import type { APIRequestContext, Browser } from "@playwright/test";

// A failed test skips the rest instead of restarting the worker, which would
// re-run beforeAll and burn the auth sign-up rate limit.
test.describe.configure({ mode: "serial" });

const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3100";
const password = "E2ePassword123!";
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;

type Role = "owner" | "admin" | "viewer";
type TestUser = { id: string; email: string };

let sql: ReturnType<typeof neon>;
let workspaceId: string | undefined;
let adminTeamId: string;
let ownerTeamId: string;
let domainOneName: string;
let domainTwoName: string;
const userIds: string[] = [];
const users = {} as Record<Role, TestUser>;

async function signUp(
  request: APIRequestContext,
  role: Role,
): Promise<TestUser> {
  const email = `e2e-${runId}-${role}@example.com`;
  const response = await request.post(`${baseURL}/api/auth/sign-up/email`, {
    data: { name: `E2E ${role}`, email, password },
    headers: { origin: baseURL },
  });
  if (!response.ok()) {
    throw new Error(
      `Sign-up for ${role} failed (${response.status()}): ${await response.text()}`,
    );
  }
  const body = (await response.json()) as { user?: { id?: string } };
  if (!body.user?.id) {
    throw new Error(`Sign-up for ${role} returned no user id`);
  }
  userIds.push(body.user.id);
  return { id: body.user.id, email };
}

async function signIn(browser: Browser, email: string) {
  const context = await browser.newContext();
  const response = await context.request.post(
    `${baseURL}/api/auth/sign-in/email`,
    {
      data: { email, password },
      headers: { origin: baseURL },
    },
  );
  if (!response.ok()) {
    throw new Error(
      `Sign-in for ${email} failed (${response.status()}): ${await response.text()}`,
    );
  }
  return { context, page: await context.newPage() };
}

test.beforeAll(async ({ request }) => {
  const databaseUrl = process.env.E2E_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "E2E_DATABASE_URL is required; point it at a disposable database branch",
    );
  }
  sql = neon(databaseUrl);

  users.owner = await signUp(request, "owner");
  users.admin = await signUp(request, "admin");
  users.viewer = await signUp(request, "viewer");

  const [workspace] = await sql`
    insert into workspaces (name, owner_id)
    values (${`E2E workspace ${runId}`}, ${users.owner.id})
    returning id
  `;
  workspaceId = workspace.id as string;

  for (const [user, role] of [
    [users.owner, "owner"],
    [users.admin, "admin"],
    [users.viewer, "viewer"],
  ] as const) {
    await sql`
      insert into workspace_members (workspace_id, user_id, role)
      values (${workspaceId}, ${user.id}, ${role})
    `;
  }

  await sql`
    insert into subscriptions (
      owner_id,
      plan,
      status,
      customer_subscription_code
    )
    values (
      ${users.owner.id},
      'ultimate',
      'active',
      ${`SUB_e2e_${runId}`}
    )
  `;

  const [adminTeam] = await sql`
    insert into teams (workspace_id, name, owner_id)
    values (${workspaceId}, ${`E2E admin team ${runId}`}, ${users.admin.id})
    returning id
  `;
  adminTeamId = adminTeam.id as string;
  await sql`
    insert into team_members (team_id, user_id, role)
    values (${adminTeamId}, ${users.admin.id}, 'owner')
  `;

  const [ownerTeam] = await sql`
    insert into teams (workspace_id, name, owner_id)
    values (${workspaceId}, ${`E2E owner team ${runId}`}, ${users.owner.id})
    returning id
  `;
  ownerTeamId = ownerTeam.id as string;
  await sql`
    insert into team_members (team_id, user_id, role)
    values (${ownerTeamId}, ${users.owner.id}, 'owner')
  `;

  domainOneName = `E2E One ${runId}`;
  domainTwoName = `E2E Two ${runId}`;

  const [domainOne] = await sql`
    insert into domains (owner_id, workspace_id, name, slug, embed_secret)
    values (
      ${users.owner.id},
      ${workspaceId},
      ${domainOneName},
      ${`e2e-${runId}-one`},
      ${randomUUID()}
    )
    returning id
  `;
  const [domainTwo] = await sql`
    insert into domains (owner_id, workspace_id, name, slug, embed_secret)
    values (
      ${users.owner.id},
      ${workspaceId},
      ${domainTwoName},
      ${`e2e-${runId}-two`},
      ${randomUUID()}
    )
    returning id
  `;

  const [agentOne] = await sql`
    insert into agents (domain_id, name)
    values (${domainOne.id}, ${`E2E agent one ${runId}`})
    returning id
  `;
  const [agentTwo] = await sql`
    insert into agents (domain_id, name)
    values (${domainTwo.id}, ${`E2E agent two ${runId}`})
    returning id
  `;

  await sql`
    insert into conversations (agent_id, title)
    values (${agentOne.id}, 'E2E conversation one')
  `;
  await sql`
    insert into conversations (agent_id, title)
    values (${agentTwo.id}, 'E2E conversation two')
  `;
});

test.afterAll(async () => {
  if (!sql) return;
  if (workspaceId) {
    await sql`delete from domains where workspace_id = ${workspaceId}`;
    await sql`delete from workspaces where id = ${workspaceId}`;
  }
  for (const userId of userIds) {
    await sql`delete from "user" where id = ${userId}`;
  }
});

test("owner sees real overview data and can change domain and range", async ({
  browser,
}) => {
  const { context, page } = await signIn(browser, users.owner.email);
  const pageErrors: Error[] = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  try {
    await page.goto(`${baseURL}/dashboard`);
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Recent domains" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /Resolution rate/ }),
    ).toBeVisible();

    const domainSelect = page.getByLabel("Selected domain");
    await expect(domainSelect.locator("option:checked")).toHaveText(
      domainOneName,
    );

    await page.getByRole("link", { name: "Last 7 days" }).click();
    await expect(page).toHaveURL(/range=7/);
    await expect(page.getByText(/Last 7 days/).first()).toBeVisible();

    await domainSelect.selectOption({ label: domainTwoName });
    await expect(domainSelect.locator("option:checked")).toHaveText(
      domainTwoName,
    );
    await expect(page).toHaveURL(/domainId=/);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("owner sees both domains, can reply, and can manage billing", async ({
  browser,
}) => {
  const { context, page } = await signIn(browser, users.owner.email);
  try {
    await page.goto(`${baseURL}/dashboard/conversations`);
    await expect(
      page.getByRole("heading", { name: "Conversations" }),
    ).toBeVisible();
    await expect(page.getByText("E2E conversation one")).toBeVisible();
    await expect(page.getByText("E2E conversation two")).toBeVisible();

    await page.getByRole("link", { name: domainOneName }).click();
    await expect(page.getByText("E2E conversation one")).toBeVisible();
    await expect(page.getByText("E2E conversation two")).toHaveCount(0);

    await page.getByRole("link", { name: "All domains" }).click();
    await page.getByText("E2E conversation one").click();
    await expect(page.getByPlaceholder(/Reply as the business/)).toBeVisible();

    await page.goto(`${baseURL}/dashboard/billing`);
    await expect(
      page.getByText(/This workspace is on the Enterprise plan/),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Upgrade" }).first(),
    ).toBeVisible();

    await page.goto(`${baseURL}/dashboard/settings`);
    await page.getByRole("button", { name: "Delete my account" }).click();
    const deleteDialog = page.getByRole("dialog");
    await deleteDialog.getByLabel("Password", { exact: true }).fill(password);
    await deleteDialog.getByLabel("Type DELETE to confirm").fill("DELETE");
    await deleteDialog
      .getByRole("button", { name: "Delete account" })
      .click();
    await expect(deleteDialog.getByRole("alert")).toContainText(
      "Transfer ownership",
    );
  } finally {
    await context.close();
  }
});

test("admin sees the shared inbox but cannot change billing", async ({
  browser,
}) => {
  const { context, page } = await signIn(browser, users.admin.email);
  try {
    await page.goto(`${baseURL}/dashboard/conversations`);
    await expect(page.getByText("E2E conversation one")).toBeVisible();
    await expect(page.getByText("E2E conversation two")).toBeVisible();
    await page.getByText("E2E conversation one").click();
    await expect(page.getByPlaceholder(/Reply as the business/)).toBeVisible();

    await page.goto(`${baseURL}/dashboard/billing`);
    await expect(
      page.getByText(/This workspace is on the Enterprise plan/),
    ).toBeVisible();
    await expect(
      page.getByText("Only the workspace owner can change the plan."),
    ).toHaveCount(3);
    await expect(
      page.getByRole("button", { name: "Upgrade" }),
    ).toHaveCount(0);

    const checkout = await context.request.post(
      `${baseURL}/api/billing/checkout`,
      { data: { plan: "standard" }, headers: { origin: baseURL } },
    );
    expect(checkout.status()).toBe(403);
  } finally {
    await context.close();
  }
});

test("viewer reads both domains but cannot reply or create campaigns", async ({
  browser,
}) => {
  const { context, page } = await signIn(browser, users.viewer.email);
  try {
    await page.goto(`${baseURL}/dashboard/conversations`);
    await expect(page.getByText("E2E conversation one")).toBeVisible();
    await expect(page.getByText("E2E conversation two")).toBeVisible();
    await page.getByText("E2E conversation one").click();
    await expect(
      page.getByText(/You have viewer access to this workspace/),
    ).toBeVisible();
    await expect(page.getByPlaceholder(/Reply as the business/)).toHaveCount(0);

    await page.goto(`${baseURL}/dashboard/campaigns`);
    await expect(
      page.getByText(
        "Viewers can read campaigns but cannot create, schedule, or send them.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "New campaign" }),
    ).toHaveCount(0);

    const createCampaign = await context.request.post(
      `${baseURL}/api/campaigns`,
      {
        data: {
          name: "E2E blocked campaign",
          subject: "Blocked",
          body: "Viewers cannot send this.",
          audience: "all",
        },
        headers: { origin: baseURL },
      },
    );
    expect(createCampaign.status()).toBe(403);
  } finally {
    await context.close();
  }
});

test("owner transfers ownership and the workspace plan follows the new owner", async ({
  browser,
}) => {
  const { context, page } = await signIn(browser, users.owner.email);
  try {
    await page.goto(`${baseURL}/dashboard/team?workspace=${workspaceId}`);
    await expect(page.getByText("Members", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Make owner" }).click();
    await page.getByRole("button", { name: "Transfer ownership" }).click();

    await expect
      .poll(async () => {
        const [workspace] = await sql`
          select owner_id from workspaces where id = ${workspaceId}
        `;
        return workspace?.owner_id;
      })
      .toBe(users.admin.id);

    const members = await sql`
      select user_id, role
      from workspace_members
      where workspace_id = ${workspaceId}
    `;
    expect(
      members.find((member) => member.user_id === users.admin.id)?.role,
    ).toBe("owner");
    expect(
      members.find((member) => member.user_id === users.owner.id)?.role,
    ).toBe("admin");

    const domains = await sql`
      select plan from domains where workspace_id = ${workspaceId}
    `;
    expect(domains).toHaveLength(2);
    expect(domains.every((domain) => domain.plan === "free")).toBe(true);
  } finally {
    await context.close();
  }
});

test("account deletion is blocked by shared data, then reassigns owned teams", async ({
  browser,
}) => {
  const newOwner = await signIn(browser, users.admin.email);
  try {
    const blocked = await newOwner.context.request.post(
      `${baseURL}/api/auth/delete-user`,
      { data: { password }, headers: { origin: baseURL } },
    );
    expect(blocked.status()).toBe(409);
    const body = (await blocked.json()) as { message?: string };
    expect(body.message).toContain("Transfer ownership");
  } finally {
    await newOwner.context.close();
  }

  const oldOwner = await signIn(browser, users.owner.email);
  try {
    // The subscription belongs to the account, so it stays manageable after
    // the workspace is handed off to someone else.
    await oldOwner.page.goto(`${baseURL}/dashboard/settings`);
    await expect(
      oldOwner.page.getByText("Subscription", { exact: true }),
    ).toBeVisible();
    await expect(
      oldOwner.page.getByRole("button", { name: "Cancel subscription" }),
    ).toBeVisible();

    await sql`
      update subscriptions
      set status = 'canceled'
      where owner_id = ${users.owner.id}
    `;

    const deleted = await oldOwner.context.request.post(
      `${baseURL}/api/auth/delete-user`,
      { data: { password }, headers: { origin: baseURL } },
    );
    const deletedBody = await deleted.text();
    expect(deleted.ok(), deletedBody).toBe(true);
  } finally {
    await oldOwner.context.close();
  }

  const [workspace] = await sql`
    select owner_id from workspaces where id = ${workspaceId}
  `;
  expect(workspace.owner_id).toBe(users.admin.id);

  const [team] = await sql`
    select owner_id from teams where id = ${ownerTeamId}
  `;
  expect(team.owner_id).toBe(users.admin.id);

  const [teamOwner] = await sql`
    select role from team_members
    where team_id = ${ownerTeamId} and user_id = ${users.admin.id}
  `;
  expect(teamOwner.role).toBe("owner");

  const [deletedUser] = await sql`
    select id from "user" where id = ${users.owner.id}
  `;
  expect(deletedUser).toBeUndefined();
});
