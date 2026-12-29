# N+1 and Big-O Fix Plan

Status: in progress. P0-1 through P0-5 are implemented. P1-1 is implemented. P1-2 is implemented, including batched Postgres/MySQL driver introspection behind `DATASOURCES_BATCH_INTROSPECTION`. P1-3 is implemented. P1-4 is implemented for the hot paths: single-join access/plan, agents page, layout plan reuse, dashboard request cache for domains/workspaces/plan, and domains-detail reuse. A dashboard request now runs 4 data statements plus 2 auth session lookups; session/`findWorkspaceRole` caching is deferred because it would save one lookup and carries auth risk. P2-1 (analytics/usage), P2-2 (email concurrency), and P2-3 (rare team loops) are implemented. The SSE broker is implemented behind `CHAT_SSE_BROKER=1` + `DATABASE_DIRECT_URL`, with polling as the default and fallback; the 5k load test is still pending.
Scope: `services/api/src`, `apps/web`, `apps/admin`, `packages/database`.
Baseline: Neon is accessed through `neon-http` (`packages/database/src/index.ts`), so every query is an HTTP round trip. O(N) queries is much more expensive here than in a pooled Postgres app.

Line numbers below are from the analysis pass. If code moves, use the symbol names instead.

---

## 1. How to use this document

- Work top to bottom by priority.
- Apply one fix per pull request where possible.
- For every fix, keep the old method/route until the new one is verified. This is the expand → migrate → contract pattern.
- Add indexes first. They are additive and do not require code changes.
- Never run `drizzle-kit push` against production. Use hand-written migrations.
- Neon HTTP has no interactive transactions. Batch fixes must be single SQL statements/CTEs, or idempotent multi-step operations with compensation.
- Measure before and after. Do not accept "it feels faster" as verification.

Definitions used below:

| Symbol | Meaning |
|---|---|
| `N` | page size / number of rows in a list |
| `D` | number of domains |
| `M` | number of messages |
| `R` | number of recipients / rows in a batch |
| `S` | number of data sources |
| `C` | number of concurrent SSE clients |
| `P` | polls per second per SSE client |

---

## 2. Executive summary

The worst issues are not the classic admin loops. They are:

1. SSE polling doing 2 DB queries every 500 ms per connected client and re-reading old messages.
2. Conversation list loading every message for up to 100 conversations.
3. Domains list doing up to 3 queries per domain even though all data is already loaded.
4. Product bulk actions sending one HTTP request per selected product.
5. Admin list pages doing 2–3 queries per row inside `Promise.all` — parallel, but still O(N) DB work.

`Promise.all` is not a fix for N+1. It reduces wall-clock latency but increases concurrent DB load. The target is fewer queries, not just concurrent queries.

---

## 3. Big-O summary

| Operation | Current | Target |
|---|---:|---:|
| Dashboard overview | O(D) queries | O(1) |
| Domains list | O(D) queries, 3 per domain | O(1) |
| Admin list pages | O(N) queries, 2–3 per row | O(1) |
| Product bulk action | O(N) HTTP requests + O(N) access checks | O(1) |
| Data-source list | O(S) queries | O(1) |
| Order sync | O(R) inserts | O(1) batch |
| Escalation notifications | O(R) inserts | O(1) batch |
| Conversation list | O(M) rows loaded | O(N) rows |
| SSE delta stream | O(C × P) queries, O(M) rows per poll | O(C) with cursor, broker at scale |
| Analytics snapshot | O(1) queries but 10 sequential | O(1) queries, parallel or one CTE |
| Dashboard auth/access | O(services) repeated session/access queries | O(1) request-scoped context |

---

## 4. Findings and fixes

### P0 — fix first

#### P0-1. SSE delta stream polls too much and re-reads old messages

**Status: implemented** (code + test/production index; widget E2E 42/42; deploy pending).

**Where**

- `services/api/src/chat/server.ts:338-369` (`buildDeltaStream`)
- `services/api/src/chat/server.ts:801-817` (`listMessagesSince`)

**Problem**

`buildDeltaStream` loops every 500 ms and calls `listMessagesSince`. That function:

- calls `requireConversation` — another query — on every poll;
- queries from the original `since`, not the `cursor` computed in the loop;
- returns every message since the stream started, not just new ones.

So an 8-second stream re-reads the same messages up to 16 times.

At 500 concurrent widget streams:

```text
500 clients × 2 polls/sec × 2 queries = ~2,000 queries/sec
```

At 5,000 concurrent streams: ~20,000 queries/sec, mostly returning nothing.

**Fix**

1. Validate the conversation once in `handleChatHistory`.
2. Remove `requireConversation` from the stream query path, or add an authorized variant.
3. Pass `cursor` into the query, not the original `since`.
4. Use `gte(messages.createdAt, cursor)` plus the existing id dedupe. Only same-timestamp rows are re-read.
5. Select only `id`, `content`, `sender`, `role`, `createdAt` instead of all columns.
6. Raise the interval to 1–2 seconds.
7. Add `messages(conversation_id, created_at)` index.

For 5,000 concurrent users, polling is still not enough. Replace it with Redis/Upstash pub/sub or Postgres `LISTEN/NOTIFY` through a persistent connection, and fan out to SSE clients. The current “no broker needed” design works for small scale, not 5k.

**Load-test decision (2026-12-03):** deferred at the time; production baseline was 8 domains, 46 conversations, 255 messages total, with 11 messages and 2 active conversations in the last 24 hours. **Update (2026-12-06):** the broker is implemented behind `CHAT_SSE_BROKER=1` + `DATABASE_DIRECT_URL`, polling remains the default and fallback, and the 5k load test is still pending. Enable it only after the load test and a staged rollout.

**Correctness tests**

- Insert a message between two polls; verify exactly one delivery.
- Insert two messages with the same `created_at`; verify no loss/duplicate.
- Verify owner-only sender filter still works.
- Verify a foreign/unauthorized conversation is rejected once, before streaming.
- Verify reconnect with the last cursor returns only newer messages.
- Verify no message is lost when the stream ends at the max wait.

**Rollback**

Keep the old polling path until the cursor path is verified. If needed, gate the broker behind an environment flag and keep polling as fallback.

---

#### P0-2. Conversation list loads every message

**Status: implemented** (one query with three lateral subqueries; parity checked on the test branch; browser E2E 6/6 passed; deploy pending).

**Where:** `services/api/src/chat/server.ts:716-742`

**Problem**

The query loads up to 100 conversations, then loads every message for all of them:

```ts
allMessages = await db
  .select()
  .from(messages)
  .where(inArray(messages.conversationId, ids));
```

It then uses only:

- the last message,
- the first user message for the title,
- an unread count.

100 conversations × 100 messages = 10,000 rows per page load. At 5k users this is enormous bandwidth and memory.

**Fix**

Return only what the UI needs with lateral joins or a CTE:

```sql
select
  c.*,
  a.name as agent_name,
  d.slug as domain_slug,
  d.name as domain_name,
  last_message.content as last_message_content,
  last_message.sender as last_message_sender,
  last_message.created_at as last_message_created_at,
  first_user.content as first_user_message,
  unread.count as unread_count
from conversations c
join agents a on a.id = c.agent_id
join domains d on d.id = a.domain_id
left join lateral (
  select content, sender, created_at
  from messages m
  where m.conversation_id = c.id
  order by m.created_at desc
  limit 1
) last_message on true
left join lateral (
  select content
  from messages m
  where m.conversation_id = c.id and m.role = 'user'
  order by m.created_at asc
  limit 1
) first_user on true
left join lateral (
  select count(*)::int as count
  from messages m
  where m.conversation_id = c.id
    and m.sender <> 'owner'
    and m.created_at > c.owner_seen_at
) unread on true
where d.workspace_id = $1
order by c.updated_at desc
limit $2;
```

This changes O(M) rows to O(N) rows. Add the composite message index.

If Drizzle makes the lateral joins awkward, use two batched queries instead:

1. `DISTINCT ON (conversation_id)` for the last message and first user message.
2. One grouped unread-count query.

Do not fall back to loading all messages.

**Correctness tests**

- Conversation with no messages: `lastMessage = null`, title fallback unchanged.
- Conversation with only assistant messages: no first-user title.
- Owner-only messages: unread count zero.
- Unread count matches the old JS filter exactly.
- Resolved/closed conversations still appear in the list.
- Identified and anonymous conversations keep their existing fields.

**Rollback**

Keep the old method until the new response is compared against fixtures. The response shape must remain identical.

---

#### P0-3. Domains list does 3 queries per domain

**Status: implemented** (pure mapper; list and detail reuse the already-loaded domain; deploy pending).

**Where**

- `apps/web/app/dashboard/domains/page.tsx:155-161`
- `services/api/src/domains/server.ts:527-545` (`getEmbedConfig`)

**Problem**

```ts
const embedConfigs = await Promise.all(
  domains.map((domain) =>
    domainsService.getEmbedConfig(domain.id, requestHeaders)
  ),
);
```

`getEmbedConfig` calls `getSession` + `findDomainAccess` (domain query + membership query). That is up to 3 queries per domain.

But `listDomains` already returned every field needed:

- `domain.slug`
- `domain.embedSecret`
- `domain.plan`
- `domain.widgetVariant`

**Fix**

Make embed config a pure mapper, not a DB call:

```ts
export function embedConfigForDomain(domain: Domain, baseUrl: string) {
  return {
    slug: domain.slug,
    widgetUrl: `${baseUrl}/widget.js`,
    secret: domain.embedSecret,
    variant: clampWidgetVariantForPlan(
      planSchema.parse(domain.plan),
      domain.widgetVariant,
    ),
  };
}
```

The list page maps over the already-loaded `domains`. The detail page can also reuse the loaded domain.

This removes 3D queries from the list page.

**Correctness tests**

- Retired widget variant still normalizes to a working variant.
- Downgraded plan still clamps to the allowed variant.
- `widgetUrl` uses the same `BETTER_AUTH_URL` fallback as before.
- Secret is unchanged.

**Rollback**

Keep `getEmbedConfig` for API compatibility. Switch the page to the pure mapper; if something is wrong, switch back without a data change.

---

#### P0-4. Dashboard overview counts conversations per domain

**Status: implemented** (one batch count; dashboard switched; deploy pending).

**Where:** `apps/web/app/dashboard/page.tsx:76-82`

**Problem**

One `countDomainConversationsToday` query per domain.

**Fix**

Add one batch method:

```ts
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
};
```

O(D) → O(1). If per-domain counts are ever needed, use `groupBy(agents.domainId)`.

**Correctness tests**

- Empty domain list returns 0 without querying.
- Midnight boundary matches the existing `setHours(0, 0, 0, 0)` behavior.
- Multiple domains sum correctly.
- Domains with no conversations contribute 0.

**Rollback**

Keep `countDomainConversationsToday` for other callers. Switch the dashboard to the batch method.

---

#### P0-5. Product bulk actions are N HTTP requests

**Status: implemented** (one `POST /api/products` action, `deleteMany` / `setActiveMany`, 500-id cap, dedupe; deploy pending).

**Where**

- `apps/web/components/dashboard/product-table.tsx:142-156`
- `apps/web/components/dashboard/product-grid.tsx:98-110`

**Problem**

```ts
await Promise.all(ids.map(deleteProduct));
```

Each `deleteProduct` calls `DELETE /api/products/[id]`, which does session lookup, product access lookup, and delete.

Selecting 100 products means 100 HTTP requests and 200–300 DB queries.

**Fix**

Add one bulk endpoint and service method:

```ts
// API: DELETE /api/products with { domainId, ids }
async deleteMany(
  input: { domainId: string; ids: string[] },
  headers: Headers,
) {
  await requireDomainAccess(input.domainId, headers, true);
  await db.delete(products).where(
    and(
      eq(products.domainId, input.domainId),
      inArray(products.id, input.ids),
    ),
  );
}
```

Use the same pattern for activate/deactivate with one `UPDATE ... SET active = ? WHERE domain_id = ? AND id IN (...)`.

Important: scope by `domainId` in SQL, not just the access check, so an id from another domain cannot be affected. Cap the batch size (e.g. 500) and dedupe ids.

Implemented as `POST /api/products` with `{ action, domainId, ids }`, matching the existing customer bulk endpoint. The table/grid send one request and refetch once.

**Correctness tests**

- Empty ids is a no-op.
- Cross-domain ids are ignored.
- Viewer gets forbidden.
- More than the cap is rejected or chunked.
- UI refetches once after the bulk action.
- Single-item delete route still works for other callers.

**Rollback**

Keep the per-id route. Add the bulk route, switch the UI, and keep the old route until the new path is verified.

---

### P1 — high impact, moderate effort

#### P1-1. Admin list pages are parallel N+1s

**Status: implemented** (list users/domains/workspaces/conversations are batched; platform stats is one statement; user detail reads run in parallel). Verified against the test branch.

**Where:** `apps/admin/services/admin-service.ts`

| Function | Current queries | Target |
|---|---:|---:|
| `listUsers` lines 81–114 | 2 per user + 2 base | 2 total |
| `listDomains` lines 208–233 | 2 per domain + 2 base | 3 total |
| `listWorkspaces` lines 324–350 | 3 per workspace + 2 base | 1–4 total |
| `listConversations` lines 393–421 | 3 per conversation + 2 base | 2 total |

`Promise.all` makes the wall-clock look better, but the DB still executes 40–60 queries for a 20-row page, or 200–300 for a 100-row page.

**Fixes**

- `listUsers`: the second query re-selects the same `user` row just to read `updatedAt`. Select `updatedAt` in the initial query and delete that query. Then fetch all domains for the page’s user ids in one `inArray(domains.ownerId, userIds)` query and group in JS. 2 queries total.
- `listDomains`: fetch owners for all domain ids in one `inArray` query, and conversation counts in one grouped query:

  ```ts
  db.select({ domainId: agents.domainId, count: count() })
    .from(conversations)
    .innerJoin(agents, eq(conversations.agentId, agents.id))
    .where(inArray(agents.domainId, domainIds))
    .groupBy(agents.domainId)
  ```

- `listWorkspaces`: either use correlated subqueries for member/domain counts in the initial select, or do 3 batched `inArray`/grouped queries.
- `listConversations`: join `agents` and `domains` in the initial conversation query, then fetch message counts grouped by conversation id. 2 queries.
- `getPlatformStats` lines 19–42: 6 sequential counts. Use one SQL statement with subselects, or at minimum `Promise.all`.
- `getUserDetail` lines 124–161: 4 sequential independent queries; use `Promise.all`.

**Correctness tests**

- User with 0, 1, and multiple domains: domain count and best plan.
- Domain with 0 conversations: count 0.
- Workspace with 0 members/domains: counts 0.
- Conversation with 0 messages: count 0.
- Pagination total unchanged.
- Joins/aggregates do not multiply counts; use `count(distinct ...)` or separate grouped queries.

**Rollback**

Admin-only. Keep old functions until the new page renders correctly; switch back if counts differ.

---

#### P1-2. Data-source list and order sync are N+1

**Status: implemented** for the request path, sync write path (list, table selection, order upsert, metadata refresh), and Postgres/MySQL driver introspection. MongoDB introspection stays per-collection; it does not batch cleanly.

**Where:** `services/api/src/datasources/server.ts`

**Fixes**

- `list` lines 474–500: one `data_source_tables` query per source. Fix:

  ```ts
  const tables = await db
    .select(...)
    .from(dataSourceTables)
    .where(inArray(dataSourceTables.dataSourceId, sourceIds));
  ```

  Group by `dataSourceId` in JS. O(S) → O(1).

- `updateTables` lines 515–539: one `UPDATE` per selection. Fix with one `UPDATE ... FROM jsonb_to_recordset(...)` or a `CASE` statement. The existing index on `data_source_tables.data_source_id` supports it.

- `upsertSyncedOrders` lines 136–162: one `INSERT ... ON CONFLICT` per order. This is the same shape as `upsertSyncedProducts`, which already batches. Fix:

  ```ts
  const byExternalKey = new Map<string, MappedOrder>();
  for (const row of input.rows) byExternalKey.set(row.externalKey, row);

  await db.insert(payments).values(
    [...byExternalKey.values()].map((row) => ({ ... }))
  ).onConflictDoUpdate({
    target: [payments.domainId, payments.externalKey],
    set: { ... },
  });
  ```

  O(R) → O(1). Dedupe by `externalKey` so the last row wins within a batch, matching the old comment.

- Metadata refresh lines 666–679: one update per table. Batch with `jsonb_to_recordset` or `UPDATE ... FROM (VALUES ...)`.

- Driver introspection (`postgres.ts:89-121`, `mysql.ts:43-68`, `mongodb.ts:43-65`): one columns query and one count query per table. This is background sync, not a request path, but it will hurt when users have many tables. Fix Postgres/MySQL columns with one `information_schema.columns WHERE table_name = ANY(...)` query. Use approximate row counts (`pg_class.reltuples`, `information_schema.tables.table_rows`) or compute exact counts only for included tables.

  Implemented: Postgres/MySQL load all columns in one `information_schema.columns` query and all exact counts in one `UNION ALL` statement. If either batched statement fails, the driver falls back to the legacy per-table loop, so one bad table cannot blank the whole list. `DATASOURCES_BATCH_INTROSPECTION=0` restores the legacy path without a deploy. Row counts stay exact; no approximate-count behavior change. MongoDB keeps its per-collection loop.

**Correctness tests**

- Data-source list strips `credentialsEncrypted` exactly as before.
- Tables are grouped under the correct source.
- Duplicate `externalKey` rows in one batch: last wins.
- Unique constraint still prevents duplicates.
- Empty source/table/order lists are no-ops.
- Sync failure on one table still does not abort the whole sync.

**Rollback**

Keep old per-row functions until the batched path is verified. The order sync is the riskiest because of last-wins semantics.

---

#### P1-3. Escalation notifications insert one row at a time

**Status: implemented** (one insert per 500 recipients; `reopen`/`ensure` modes preserved; deploy pending).

**Where**

- `services/api/src/chat/server.ts:1184-1200`
- `services/api/src/notifications/server.ts:89-125`

**Problem**

One `INSERT ... ON CONFLICT` per recipient.

**Fix**

Add bulk variants:

```ts
export async function notifyConversationEscalatedMany(
  db: Database,
  inputs: ConversationEscalatedNotificationInput[],
  mode: "reopen" | "ensure",
) {
  if (inputs.length === 0) return;

  const values = inputs.map(buildEscalationNotification);
  const query = db.insert(notifications).values(values);

  if (mode === "ensure") {
    await query.onConflictDoNothing({
      target: [notifications.userId, notifications.dedupeKey],
    });
    return;
  }

  await query.onConflictDoUpdate({
    target: [notifications.userId, notifications.dedupeKey],
    set: {
      title: sql`excluded.title`,
      body: sql`excluded.body`,
      readAt: null,
      updatedAt: sql`excluded.updated_at`,
      expiresAt: sql`excluded.expires_at`,
    },
  });
}
```

Map recipients in `escalateConversationToHuman` and call it once. O(R) → O(1). Chunk at ~500 recipients if workspaces can be very large.

**Correctness tests**

- First escalation creates unread notifications for every editor.
- Repeated escalation with `wasEscalated = true` does not reopen a read notification.
- Missing row repair still inserts.
- Viewers do not receive notifications.
- Dedupe key is unchanged.
- Owner email behavior is unchanged.

**Rollback**

Keep single-row functions for other callers. Switch the escalation path after the bulk path passes the read/unread tests.

---

#### P1-4. Repeated session/access checks on every dashboard page

**Status: implemented for the hot paths.** `findDomainAccess` and `resolveWorkspacePlan` are single joins; the agents page uses one access check; the layout reuses its workspace rows for the active plan; dashboard pages share request-scoped domains/workspaces/plan reads; domains detail reuses the loaded domain. Session and `findWorkspaceRole` caching is deferred: a measured dashboard request runs 4 data statements plus 2 auth session lookups, so caching the session would save one lookup at the highest auth risk.

**Where**

- `apps/web/app/dashboard/layout.tsx:33-59`
- `services/api/src/workspaces/access.ts:33-60`
- `services/api/src/workspaces/plan.ts:34-52`
- `apps/web/app/dashboard/conversations/page.tsx:26-83`
- `apps/web/app/dashboard/agents/page.tsx:31-45`
- `apps/web/app/dashboard/domains/page.tsx:49-59`
- `apps/web/app/dashboard/settings/page.tsx:33-40`
- `apps/web/app/dashboard/billing/page.tsx:46-55`

**Problem**

This is not a classic N+1, but it is a large constant cost per request.

- `layout.tsx` calls `getSession`, `listDomains`, `listWorkspaces`, `getActiveWorkspacePlan`.
- `listDomains` itself calls `getSession` + `resolveActiveWorkspaceId` + domains.
- `getActiveWorkspacePlan` calls `getSession` + `resolveActiveWorkspaceId` + `resolveWorkspacePlan` (2 queries).
- Then the page calls `getSession` and `listDomains` again.
- Conversations page calls `getActiveWorkspaceId`, `getWorkspace`, and `listConversationsForWorkspace` — three membership checks.
- Agents page calls `listAgents` and `getDefaultAgentId`; both call `requireDomainAccess`.
- Domains detail calls four services, each re-checking session/access.

This is roughly 9–12 auth/workspace queries before page content on some pages.

**Fixes**

1. Collapse `findDomainAccess` to one query:

   ```ts
   const [row] = await db
     .select({ domain: domains, role: workspaceMembers.role })
     .from(domains)
     .leftJoin(
       workspaceMembers,
       and(
         eq(workspaceMembers.workspaceId, domains.workspaceId),
         eq(workspaceMembers.userId, userId),
       ),
     )
     .where(eq(domains.id, domainId))
     .limit(1);

   if (!row) return { kind: "not_found" };
   if (!row.role) return { kind: "forbidden" };
   return { kind: "ok", domain: row.domain, role: row.role };
   ```

   Every `requireDomainAccess` goes from 3 queries to 2.

2. Collapse `resolveWorkspacePlan` to one join:

   ```ts
   const [row] = await db
     .select({ plan: subscriptions.plan, status: subscriptions.status })
     .from(workspaces)
     .leftJoin(subscriptions, eq(subscriptions.ownerId, workspaces.ownerId))
     .where(eq(workspaces.id, workspaceId))
     .limit(1);
   ```

3. Request-scoped cache for `getSession`, `listDomains`, `listWorkspaces`, `getActiveWorkspacePlan`, and `findWorkspaceRole`. Use React `cache()` in a server-only web wrapper, keyed by the session cookie, so layout and page share one result per request. Do **not** use `unstable_cache` for per-user data.

4. Layout already has `workspaces`; compute `activeWorkspaceId` from that array and fetch the plan for that id instead of calling `getActiveWorkspacePlan`, which re-resolves the active workspace.

5. Agents page: add `listAgentsWithDefault(domainId)` or call `listAgents` and `getDefaultAgentId` in parallel after one access check.

6. Domains detail: reuse the loaded `domain` for embed config, and rely on request cache for the AI/identity settings.

**Correctness tests**

- `findDomainAccess`: missing domain → `not_found`; existing domain but no membership → `forbidden`; member → role.
- `resolveWorkspacePlan`: no workspace → `free`; no subscription → `free`; `active`/`trialing`/`past_due` → paid; canceled/incomplete → `free`.
- Request cache: user A cannot see user B’s domains/workspaces; two sessions in the same process do not share cache.
- Viewer role still cannot mutate.
- Dashboard layout and page render with the same domains/plan as before.

**Rollback**

Remove the cache wrapper or switch callers back to the uncached methods. No data migration involved.

---

### P2 — worth doing, lower urgency

#### P2-1. Analytics runs 10 independent queries sequentially

**Status: implemented.** Analytics runs all ten reads in one `Promise.all`; usage runs its three counts and the plan lookup together. Results and ordering are unchanged.

**Where:** `services/api/src/analytics/server.ts:115-326`

Conversations, leads, bookings, payments, booking statuses, booking status rows, conversation status rows, payment status rows, top products, and campaigns are all independent. They run one after another, so p95 latency is the sum of 10 round trips.

**Fix:** start them with `Promise.all` after the access check. If 10 concurrent Neon HTTP queries are too much, combine them into one CTE query. Add the missing indexes listed below.

**Usage** (`services/api/src/usage/server.ts:92-131`) has the same pattern with 4 sequential queries; use `Promise.all`.

**Billing/settings pages** also make independent service calls sequentially; parallelize and cache.

**Correctness tests**

- Analytics totals/series/status/campaigns match the old output for the same fixtures.
- Empty range returns zeros.
- Parallel reads within one request may see slightly different snapshots; the old sequential reads could too. This is not a regression, but note it.
- Usage counts/limits match.

---

#### P2-2. Email campaign processing is per-recipient

**Status: implemented.** Recipient sends run with bounded concurrency (5) and status writes are batched: one `UPDATE ... FROM jsonb_to_recordset` for sent rows and one `inArray` update for failed rows. Campaign claiming stays sequential, so a retry cannot double-send. `mapWithConcurrency` is unit-tested for the bound, order, empty input, and error propagation.

**Where**

- `services/api/src/email/server.ts:532-556`
- `services/api/src/email/server.ts:322-372`

For each recipient: send one email, then update one row. For each campaign: claim and deliver sequentially.

**Fix:** send with bounded concurrency (5–10) and batch status updates with one `UPDATE ... FROM (VALUES ...)` or `jsonb_to_recordset`. For large campaigns, move delivery to a queue/worker.

**Correctness tests**

- Failed sends still mark only that recipient failed.
- Retry/cool-down semantics unchanged.
- Campaign counts (`sentCount`, `failedCount`) match.
- No duplicate sends if the process retries.
- Rate limits/provider errors still surface.

---

#### P2-3. Rare per-team loops

**Status: implemented.** Member removal now writes all new team memberships in one insert (`ON CONFLICT DO UPDATE`) and moves all owned teams in one update. Account deletion joins teams to their workspace owners, inserts all memberships in one statement, then updates teams grouped by distinct owner (normally one). The write order is unchanged: membership exists before ownership moves. Service tests cover single-team transfer, multi-team transfer, workspace-owner reassignment, and the existing deletion blockers.

**Where**

- `services/api/src/workspaces/server.ts:799-829` — 3 queries per owned team on member removal.
- `services/api/src/workspaces/account-deletion.ts:40-73` — 3 queries per owned team.

These operations stayed rare, but the loop was removed so cost no longer scales with team count. The batched writes use one `INSERT ... ON CONFLICT` plus one `UPDATE ... WHERE id IN (...)` (or one per distinct workspace owner on account deletion).

**Correctness tests**

- Team ownership transfers to the workspace owner.
- Workspace owner gets team membership before ownership moves.
- A failed step cannot leave a team owned by a non-member.
- Account deletion blockers still work.

---

## 5. Safe step-by-step application plan

### Phase 0 — Baseline and guardrails

Do this before changing queries.

1. Record current p95 latency and query counts for:
   - dashboard overview,
   - domains list,
   - conversations list,
   - agents page,
   - admin list pages,
   - chat send,
   - SSE stream.
2. Capture `EXPLAIN (ANALYZE, BUFFERS)` for:
   - conversation list,
   - daily conversation count,
   - analytics snapshot,
   - SSE delta query.
3. Record baseline DB QPS and connection errors under a small load test.
4. Add a dev-only query counter or use Drizzle logging / `pg_stat_statements`. Do not add production overhead.
5. Define acceptance thresholds:

   | Page/operation | Query budget |
   |---|---:|
   | Dashboard overview | ≤ 5 |
   | Domains list | ≤ 4 |
   | Agents page | ≤ 5 |
   | Conversations page | ≤ 6 |
   | Admin list page | ≤ 4 |
   | Product bulk action | 1 request, ≤ 2 queries |
   | Chat send before AI | ≤ 8 |
   | SSE stream | 1 validation query, then 1 query per poll (short term) |

### Phase 1 — Add indexes (safe, additive)

1. Create the next hand-written migration in `packages/database/drizzle/` (currently the next number is `0044`).
2. Use `CREATE INDEX CONCURRENTLY` outside a transaction.
3. Apply to the test Neon branch first.
4. Run `EXPLAIN` and the test suites.
5. Apply to production during low traffic.
6. Verify with `pg_indexes`.

Indexes can be deployed before the code that uses them. Queries still work without them, just slower.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_conversation_created_idx
  ON messages (conversation_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS conversations_agent_created_idx
  ON conversations (agent_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS conversations_agent_updated_idx
  ON conversations (agent_id, updated_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS leads_conversation_created_idx
  ON leads (conversation_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS bookings_domain_created_idx
  ON bookings (domain_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS payments_domain_created_idx
  ON payments (domain_id, created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS campaigns_workspace_created_idx
  ON campaigns (workspace_id, created_at);
```

Optional, only if notification recipient queries show up hot:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS workspace_members_workspace_role_idx
  ON workspace_members (workspace_id, role);
```

`messages_conversation_created_idx` is the most important. It helps SSE, conversation list, history, and context queries.

Do not modify existing migrations. Do not run `drizzle-kit push` against production.

### Phase 2 — Low-risk read-path fixes

These preserve response shapes and do not change write behavior.

1. **Domains list pure mapper** (P0-3)
   - Add `embedConfigForDomain`.
   - Switch `apps/web/app/dashboard/domains/page.tsx` list branch.
   - Keep `getEmbedConfig` for API compatibility.
   - Test retired variants/downgraded plans.

2. **Dashboard batch count** (P0-4)
   - Add `countConversationsTodayForDomains`.
   - Switch `apps/web/app/dashboard/page.tsx`.
   - Keep `countDomainConversationsToday` for other callers.
   - Test midnight/empty domains.

3. **Conversation list lateral query** (P0-2)
   - Add a new service method or a new query inside the existing method.
   - Keep the old method until response fixtures match.
   - Compare old vs new output in a test with:
     - no messages,
     - only assistant messages,
     - owner messages,
     - unread messages,
     - resolved/closed conversations.
   - Switch the page after the comparison passes.

4. **Agents page** (P1-4)
   - Add `listAgentsWithDefault` or parallelize `listAgents` + `getDefaultAgentId` after one access check.
   - Keep old methods.

### Phase 3 — Batch writes and bulk endpoints

1. **Product bulk** (P0-5)
   - Add service `deleteMany` / `setActiveMany`.
   - Add bulk API route.
   - Keep per-id routes.
   - Switch `product-table.tsx` and `product-grid.tsx`.
   - Test cross-domain ids, empty ids, cap, viewer.
   - Roll back by switching the UI to the per-id route.

2. **Notifications bulk** (P1-3)
   - Add `notifyConversationEscalatedMany` / `ensure...Many`.
   - Keep single-row functions.
   - Switch `escalateConversationToHuman`.
   - Test read/unread and repeated escalation.

3. **Data-source list/order sync** (P1-2)
   - Batch `list` tables.
   - Batch `updateTables`.
   - Batch `upsertSyncedOrders`.
   - Batch metadata refresh.
   - Keep old functions until tests pass.
   - Test duplicate `externalKey` last-wins and credentials stripping.

4. **Admin list pages** (P1-1)
   - Admin-only, low customer blast radius.
   - Batch one function at a time.
   - Compare counts and pagination before switching.
   - Keep old functions until verified.

### Phase 4 — Request context and access checks

1. Collapse `findDomainAccess` to one query.
2. Collapse `resolveWorkspacePlan` to one join.
3. Add a server-only request cache for:
   - `getSession`,
   - `listDomains`,
   - `listWorkspaces`,
   - `getActiveWorkspacePlan`,
   - `findWorkspaceRole`.
4. Switch layout/pages one at a time.
5. Test two different users in the same process; no cross-user leakage.
6. Test `not_found` vs `forbidden` and all plan statuses.
7. Remove uncached duplicates only after all callers are switched.

Do not use `unstable_cache` for per-user data. Request cache must not outlive the request.

### Phase 5 — SSE cursor and broker

1. Add a cursor-based query path alongside the old path.
2. Remove the per-poll `requireConversation` in the new path; validate once in `handleChatHistory`.
3. Add tests for no loss/duplicate, same-timestamp messages, owner filter, unauthorized access, reconnect.
4. Raise the poll interval to 1–2 seconds.
5. Deploy and monitor:
   - DB QPS,
   - stream errors,
   - message delivery latency,
   - client reconnect rate.
6. Add a broker only when sustained concurrent streams approach ~100 (revisit threshold), or when delta polling dominates database CPU:
   - Redis/Upstash pub/sub, or
   - Postgres `LISTEN/NOTIFY` via a persistent connection.
7. Keep polling as a fallback behind an environment flag until the broker is stable.

Implemented (2026-12-06): Postgres `LISTEN/NOTIFY`. `pg_notify` runs over the pooled HTTP connection; the listener uses `DATABASE_DIRECT_URL` (unpooled) and fans out to local streams. `CHAT_SSE_BROKER=1` enables it; without both variables the service keeps polling. The listener closes after 60s idle. Load test and staged enablement remain.

Do not switch to a broker and remove polling in the same change. Keep a rollback path.

### Phase 6 — Parallelize independent reads

1. Analytics: `Promise.all` the independent queries, or one CTE.
2. Usage: `Promise.all`.
3. Billing/settings: parallelize independent service calls; rely on request cache.
4. `getPlatformStats`: one SQL with subselects or `Promise.all`.
5. `getUserDetail`: `Promise.all`.

Watch connection pressure. If Neon HTTP struggles with 10 parallel queries, consolidate into one CTE rather than increasing concurrency.

### Phase 7 — Background and rare paths

1. Email: bounded concurrency + batch status updates; then queue if needed.
2. Driver introspection: batch columns queries; approximate row counts.
3. Workspace member removal / account deletion: batched (one membership insert, one team update per distinct owner).
4. Remove old methods and dead code after one stable release.

---

## 6. Per-PR checklist

Use this for every fix.

- [ ] The change has one clear scope.
- [ ] Old method/route is kept until the new one is verified.
- [ ] Empty arrays are handled without querying.
- [ ] `inArray` batches are capped/chunked (500–1,000).
- [ ] Access checks remain at the service boundary.
- [ ] Bulk writes are scoped by `domainId`/`workspaceId` in SQL.
- [ ] No interactive transaction assumptions; Neon HTTP has none.
- [ ] Tests compare old vs new output for the same fixtures.
- [ ] Query count is measured before/after.
- [ ] `EXPLAIN` shows an index scan, not a sequential scan, for hot queries.
- [ ] `pnpm --filter @repo/api test` passes.
- [ ] `pnpm --filter @repo/api check-types` passes.
- [ ] `pnpm --filter @repo/api lint` passes.
- [ ] `pnpm --filter web test` passes.
- [ ] `pnpm --filter web check-types` passes.
- [ ] `pnpm --filter web lint` passes.
- [ ] `pnpm --filter web build` passes (resource-limited).
- [ ] Widget E2E still passes if chat/widget code changed.
- [ ] Rollback path is documented in the PR.

Resource-limited build/dev commands per `AGENTS.md`:

```bash
NODE_OPTIONS="--max-old-space-size=3072" taskset -c 0-2 pnpm --filter web build
```

For the dev server, use the PTY command from `AGENTS.md`; do not launch it with plain `setsid node ... > file &`.

---

## 7. Verification commands

```bash
pnpm --filter @repo/api test
pnpm --filter @repo/api check-types
pnpm --filter @repo/api lint

pnpm --filter web test
pnpm --filter web check-types
pnpm --filter web lint
```

Production build:

```bash
NODE_OPTIONS="--max-old-space-size=3072" taskset -c 0-2 pnpm --filter web build
```

Widget E2E, if chat/widget code changed:

```bash
pnpm --filter web test:widget
```

Database checks:

```sql
-- Confirm indexes exist
select indexname, indexdef
from pg_indexes
where schemaname = 'public'
  and indexname in (
    'messages_conversation_created_idx',
    'conversations_agent_created_idx',
    'conversations_agent_updated_idx',
    'leads_conversation_created_idx',
    'bookings_domain_created_idx',
    'payments_domain_created_idx',
    'campaigns_workspace_created_idx'
  );

-- Hot query plans
explain (analyze, buffers)
select ...
```

Load test targets:

- 100 / 500 / 1,000 concurrent SSE streams.
- 100 rps dashboard.
- Admin page with pageSize 20 and 100.
- Product bulk with 1, 10, 100, 500 ids.

Track:

- p50/p95/p99 latency,
- DB queries/sec,
- connection errors/timeouts,
- SSE disconnect/reconnect rate,
- message delivery latency.

---

## 8. Rollback plan

| Change | Rollback |
|---|---|
| Index migration | Indexes are additive; leave them or drop them if write cost is a problem. No data loss. |
| Domains pure mapper | Switch page back to `getEmbedConfig`. |
| Dashboard batch count | Switch back to `countDomainConversationsToday`. |
| Conversation list | Switch back to old method; response shape unchanged. |
| Product bulk | Switch UI back to per-id route; keep bulk route unused. |
| Admin batches | Switch back to old functions; admin-only. |
| Data-source batches | Switch back to old functions; order sync last-wins must be rechecked. |
| Notifications bulk | Switch back to single-row functions. |
| Access join/cache | Remove cache wrapper; switch back to old access functions. |
| SSE cursor | Switch back to old polling path; keep both until stable. |
| Analytics/usage parallel | Revert to sequential calls; output unchanged. |
| Email batching | Revert to per-recipient updates; no data migration. |

No destructive migration is needed for any of these fixes.

---

## 9. Risk register

| Risk | Mitigation |
|---|---|
| Bulk product deletes cross-domain rows | Scope SQL by `domainId`; test with foreign ids. |
| Request cache leaks data between users | Per-request `cache()` only; test two sessions. |
| SSE cursor loses messages | Test same-timestamp inserts, reconnect, max-wait boundary. |
| `Promise.all` saturates Neon HTTP | Bound concurrency or use one CTE. |
| Admin aggregate joins multiply counts | Use `count(distinct ...)` or separate grouped queries. |
| Order sync loses last-wins semantics | Dedupe by `externalKey` before insert; test duplicates. |
| Bulk notifications reopen read notifications | Keep `ensure` vs `reopen` modes separate; test repeated escalation. |
| Index migration locks a large table | Use `CREATE INDEX CONCURRENTLY` outside a transaction. |
| `inArray` exceeds Postgres parameter limit | Chunk at 500–1,000; guard empty arrays. |
| Analytics parallel reads see mixed snapshots | Acceptable; same as sequential under read committed. Document it. |

---

## 10. Tracking checklist

### P0

- [x] SSE cursor + remove per-poll `requireConversation` + interval + message index.
  - Done: `buildDeltaStream` now polls from the advanced cursor; the stream query selects only delta fields and no longer re-checks the conversation; interval is 1000 ms; `messages_conversation_created_idx` is in the schema and migration `0044`, and is applied to both the test and production branches; widget E2E 42/42. Code is not deployed yet.
- [x] Conversation list lateral/aggregate query.
  - Done: one query with three lateral subqueries; parity checked against the old per-message derivation on 20 test-branch conversations; API 366 tests pass; browser E2E 6/6 passed. Deploy pending.
- [x] Domains list pure mapper.
  - Done: `embedConfigForDomain` maps the loaded domain; list and detail pages no longer call `getEmbedConfig` per domain. API 369 tests pass. Deploy pending.
- [x] Dashboard batch conversation count.
  - Done: `countConversationsTodayForDomains` joins agents once; the dashboard makes one count query. API 371 tests pass; test-branch parity 45/45 all-time and 1/1 for a day with activity, with 3 of 8 domains contributing zero. Deploy pending.
- [x] Product bulk endpoint + UI switch.
  - Done: `POST /api/products` handles delete/activate/deactivate with one request; SQL scopes by `domain_id`, caps at 500 and dedupes; table and grid refetch once. Single-item routes unchanged. API 379 tests pass; production web build passes. Deploy pending.

### P1

- [x] Admin `listUsers` batching.
  - Done: initial query carries `updatedAt`; all page users' domains load in one `inArray` query and group by owner.
- [x] Admin `listDomains` batching.
  - Done: owners and conversation counts load in batched queries; counts are grouped by domain.
- [x] Admin `listWorkspaces` batching.
  - Done: owners, member counts, and domain counts load in batched grouped queries.
- [x] Admin `listConversations` batching.
  - Done: agents and domains are joined in the list query; message counts load in one grouped query.
- [x] Admin `getPlatformStats` / `getUserDetail` parallelization.
  - Done: platform stats is one SQL statement with scalar subselects; user detail runs its three independent reads in parallel.
- [x] Data-source list batching.
  - Done: one `data_source_tables` query for all sources, grouped in JS; table shape and `credentialsEncrypted` stripping preserved.
- [x] Data-source `updateTables` batching.
  - Done: one `UPDATE ... FROM jsonb_to_recordset` statement; omitted fields keep their value and duplicate table names merge last-wins.
- [x] Order sync batch upsert.
  - Done: one `INSERT ... ON CONFLICT` for the batch; duplicate `externalKey` rows are deduped last-wins.
- [x] Data-source metadata refresh batching.
  - Done: one `UPDATE ... FROM jsonb_to_recordset` for all refreshed table rows.
- [x] Escalation notification bulk insert.
  - Done: `notifyConversationEscalatedMany` inserts all recipients in one statement per 500; `reopen` clears unread, `ensure` does not; empty lists are a no-op. Escalation path switched. Existing single-row wrappers kept.
- [x] `findDomainAccess` one-query join.
  - Done: domain + membership are selected with one left join; missing membership still returns `forbidden`.
- [x] `resolveWorkspacePlan` one-query join.
  - Done: plan + status are selected from workspaces with a left join; no workspace or no subscription returns `free`.
- [ ] Request-scoped cache for session/domains/workspaces/plan.
  - Partial: `apps/web/services/dashboard-data.ts` shares domains, workspaces, and the active plan between the dashboard layout and pages via React `cache()`, keyed by the cookie header. Session and `findWorkspaceRole` are not cached; they remain per-call to avoid caching auth state across service boundaries.
  - Measured: a dashboard request runs 4 data statements (domains list 2, workspaces 1, today count 1) plus 2 auth session lookups. Caching the session saves 1 of 6 round trips; not worth the auth risk.
- [x] Agents page single access check / parallel default agent.
  - Done: `listAgentsWithDefault` checks access once and loads agents + default in parallel; the page uses it.
- [x] Layout reuses its workspace rows for the active plan.
  - Done: `listWorkspaces` now returns each workspace's effective owner plan; the layout computes the active plan from that list instead of re-resolving the active workspace.
- [x] Domains detail reuses the loaded domain.
  - Done in P0-3: the page builds the embed config from the already-loaded domain row; no per-domain `getEmbedConfig` call.

### P2

- [x] Analytics `Promise.all` or CTE.
  - Done: all ten reads start together after the access check; series/status/totals mapping is unchanged.
- [x] Usage `Promise.all`.
  - Done: the three counts and the plan lookup run together.
- [x] Billing/settings parallelization.
  - Done: billing fetches access, plan, and the owner's subscription together; settings fetches settings, AI config, and subscription together. Billing still hides subscription data from non-owners.
- [x] Email bounded concurrency + batch status updates.
  - Done: `mapWithConcurrency` caps sends at 5; sent rows update in one `jsonb_to_recordset` statement, failed rows in one `inArray` update. Campaign claims stay sequential.
- [x] Driver introspection batching.
  - Done: Postgres/MySQL load columns in one `information_schema.columns` query and exact counts in one `UNION ALL` statement, with legacy per-table fallback and `DATASOURCES_BATCH_INTROSPECTION=0` as the kill switch. MongoDB stays per-collection.
- [x] Workspace member removal/account deletion batching (if needed).
  - Done: member removal writes all owner memberships in one `INSERT ... ON CONFLICT DO UPDATE` and moves all teams in one `UPDATE ... WHERE id IN (...)`. Account deletion joins teams to workspace owners, inserts memberships once, then updates teams grouped by distinct owner. Membership is written before ownership moves; tests cover both paths.
- [ ] SSE broker for 5k concurrent streams.
  - Implemented behind `CHAT_SSE_BROKER=1` + `DATABASE_DIRECT_URL`, with polling as the default/fallback. Unit tests cover wake routing and fallback timeouts; LISTEN/NOTIFY was verified against the disposable Neon branch. The 100/500/1,000/5,000-stream load test and staged enablement are still pending, so the item stays unchecked.
- [ ] Remove old methods after one stable release.

---

## 11. Definition of done

- Dashboard overview ≤ 5 data queries (measured: 4, plus 2 auth session lookups).
- Domains list ≤ 4 queries.
- Admin list page ≤ 4 queries.
- Product bulk action = 1 HTTP request, ≤ 2 queries.
- Conversation list returns O(N) rows, not O(M).
- SSE stream does not re-read old messages; 1 validation query and cursor-based polls.
- No cross-user cache leakage.
- All typecheck/lint/tests/build pass.
- `EXPLAIN` confirms the hot queries use the new indexes.
- Load test meets the agreed p95 target at the expected concurrency.
