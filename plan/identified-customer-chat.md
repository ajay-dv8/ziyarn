# Signed-in customer chat

**Status:** In progress — phases 0–10 implemented; the feature stays off for real domains until the host integration is ready. Phase 4 DB-backed method tests and Phase 11 launch work remain.  
**Applies to:** Business (`pro`), Enterprise (`ultimate`), Custom (`custom`).  
**Goal:** a customer who is logged in on a domain's own site gets one private chat that follows them across devices, without Ziyarn becoming the customer's login system.

This file is the reference and the build order. Work top to bottom. Do not skip a verification gate. The feature is off by default; Phase 9 adds the dashboard switch, and Phase 11 enables it for a test domain.

## At a glance

| Phase | What it delivers | User-visible? |
|---|---|---|
| 0 | Confirm decisions, env secret, disposable branch | No |
| 1 | Additive database migration | No |
| 2 | Plan gate (`identifiedChat`) | No |
| 3 | Key + pass primitives, tests | No |
| 4 | End-user and conversation scoping, tests | No |
| 5 | `POST /api/chat/identity` | No (dormant) |
| 6 | Identity enforcement in chat/history/escalate | No (dormant) |
| 7 | Widget core identity support | No (dormant) |
| 8 | Custom element, React, Sleek iframe | No (dormant) |
| 9 | Dashboard toggle + key generation | **Switch appears** |
| 10 | Docs and examples | Yes (docs) |
| 11 | Hardening, migration, launch | **Live for test domain** |

### Terms used below

| Term | Meaning |
|---|---|
| Host site | The customer's website that embeds the Ziyarn widget and owns its login. |
| Identity key | Private per-domain secret held by the host site's server. Starts with `zy_id_`. |
| Pass | Short-lived HMAC-signed token that proves one `end_user` to Ziyarn. |
| End user | A customer identity scoped to one domain, stored in `end_users`. |
| Open conversation | A conversation with status `active` or `escalated`; the one thread the widget resumes. |

---

## 1. Scope

### In scope for v1

- The host site owns customer login. Ziyarn never sees a password, OTP, or session cookie.
- The host site's **server** exchanges a private per-domain identity key for a short-lived signed pass.
- The widget sends that pass on chat requests. Ziyarn resolves the pass to an `end_user` scoped to one domain.
- One open conversation per identified customer per domain. "Open" means status `active` or `escalated`; the same customer on another device gets the same open conversation and history.
- A per-domain on/off switch in **Dashboard → Domains → Settings**, limited to workspace owners/admins.
- The feature is gated to Business, Enterprise and Custom plans.
- Turning the feature off, or downgrading the plan, keeps the data. New identified sessions stop; the widget falls back to anonymous chat.
- Existing anonymous chat is unchanged.

### Out of scope for v1

- Ziyarn-hosted customer accounts, email/OTP login, or passwords.
- Multiple conversations / a ChatGPT-style sidebar. v1 has one open thread.
- Live sync between two open tabs or devices. A reload fetches the latest history; there is no websocket push of every message.
- Automatically merging an anonymous conversation into an identified one after login.
- Reusing the existing `customers` table. That table is lead/CRM data, not an authenticated identity.
- Per-customer analytics, exports, or a customer-management screen.
- A per-plan customer cap. v1 is a boolean feature gate. If a cap is wanted later, add `maxIdentifiedCustomers` to `PlanLimits`; the schema already supports it.
- Ziyarn-hosted customer login. That is a separate product.

### Why this shape

The widget currently authenticates the **domain** with `x-embed-secret`. That secret is in the page HTML, so it cannot prove **who** the customer is. The widget also stores a random `visitorId` and `conversationId` in `localStorage`, so history follows the browser, not the person.

The smallest safe fix is:

1. The host site already knows the logged-in customer.
2. Its server asks Ziyarn for a pass for that customer.
3. The widget presents the pass.
4. Ziyarn stores conversations against a domain-scoped `end_user`, not a browser token.

---

## 2. Decisions

These are the recommended defaults for the plan. Confirm the open ones before Phase 1; everything else follows from them.

| Decision | v1 choice | Why |
|---|---|---|
| Who owns login? | Host site | Avoids building and securing a second auth system. |
| Identity scope | Per domain | The same email on two domains is two separate customers. |
| Thread model | One open conversation per customer per domain (`active` or `escalated`) | Meets "continue the same chat on any device" without a conversation-list UI. |
| Pass format | HMAC-signed compact token, 30-minute expiry | No new dependency; the repo already uses HMAC tokens for portal links. |
| Identity key storage | SHA-256 hash + display prefix on `domains`; raw key shown once | A database leak must not expose usable keys. |
| Key rotation | Overwrite the hash; old key stops working immediately | One active key per domain is enough for v1. Existing passes expire within 30 minutes. |
| Toggle scope | Per domain | A workspace may run several sites with different login setups. |
| Who can toggle | Workspace `owner` / `admin` | Use `canManageWorkspace`; do **not** reuse the normal domain update path, which allows members. |
| Who can read identified chats in the dashboard | Same as today: owner/admin/member can read; viewer read-only | Avoids a new access model in v1. Confirm before launch. |
| Off / downgrade | Keep data, stop new identified sessions, fall back to anonymous | No destructive surprise. |
| Existing anonymous conversations | Stay anonymous | No auto-merge. |
| Plan gate | Boolean `identifiedChat` in `PlanLimits` | Exactly matches "Business and above" with no hidden cap. |
| Token storage in the browser | Memory only | Never `localStorage`, never a URL, never a query param. |
| Identity key in the browser | Never | Only the host site's server uses it. |
| Delete policy | Cascade end user → conversations → messages; documented support procedure | Required before public launch. A full deletion UI is out of scope. |

---

## 3. Architecture

```
Host site (already logged in)
  browser ── POST /api/ziyarn-token ──► host server
                                         │
                                         │ POST /api/chat/identity
                                         │ Authorization: Bearer <per-domain identity key>
                                         │ { externalId, email?, name? }
                                         ▼
                                      Ziyarn
                                      - hash lookup of key
                                      - check domain toggle + plan
                                      - upsert end_user
                                      - sign 30-min pass
                                         │
  browser ◄──────── { token, expiresAt } ┘
     │
     │ widget request
     │ x-embed-secret: <public domain secret>
     │ Authorization: Bearer <pass>
     ▼
  Ziyarn chat API
  - verify pass signature + expiry
  - check pass.domainId == secret domain
  - check toggle + plan
  - scope conversation to end_user
```

The host server must authenticate the customer **before** calling Ziyarn. Ziyarn trusts the host's assertion because the host holds the private identity key. This is the same trust model as a server-to-server API key.

---

## 4. Data model

### 4.1 `domains`

Add to `packages/database/src/schema/domains.ts`:

| Column | Type | Default | Notes |
|---|---|---|---|
| `identified_chat_enabled` | boolean | `false` | Stored intent. Effective state also requires the plan. |
| `identity_key_hash` | text, nullable | `null` | SHA-256 hex of the raw key. Unique index. |
| `identity_key_prefix` | text, nullable | `null` | Safe display value, e.g. `zy_id_AbCd…`. |
| `identity_key_created_at` | timestamptz, nullable | `null` | When the current key was generated/rotated. |

Add `uniqueIndex("domains_identity_key_hash_idx").on(table.identityKeyHash)`. Postgres allows multiple `NULL`s in a unique index, so domains without a key are fine.

### 4.2 `end_users` (new)

New table in `packages/database/src/schema/index.ts`:

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | Referenced by conversations. |
| `domain_id` | uuid, not null | FK `domains.id`, `onDelete: cascade`. |
| `external_id` | text, not null | The host's stable customer id. Never trust this from the browser; it comes from the identity endpoint body after key verification. |
| `email` | text, nullable | Optional. Stored as provided; no lookup by email in v1. |
| `name` | text, nullable | Optional. |
| `created_at` | timestamptz, not null | |
| `last_seen_at` | timestamptz, not null | Updated on every token issuance. |

Indexes:

- `uniqueIndex("end_users_domain_external_id_idx").on(endUsers.domainId, endUsers.externalId)` — the upsert target.
- `index("end_users_domain_id_idx").on(endUsers.domainId)`.

`external_id` is case-sensitive. Document that the host must use the same stable value every time, e.g. its user id, not an email.

### 4.3 `conversations`

Add:

| Column | Type | Notes |
|---|---|---|
| `end_user_id` | uuid, nullable | FK `end_users.id`, `onDelete: cascade`. |

Indexes:

- `index("conversations_end_user_id_idx").on(table.endUserId)`.
- A **partial unique index** enforcing one open identified conversation per customer. Open means `active` or `escalated`:
  ```sql
  CREATE UNIQUE INDEX conversations_open_end_user_idx
    ON conversations (end_user_id)
    WHERE end_user_id IS NOT NULL AND status IN ('active', 'escalated');
  ```
  Drizzle can express this with `uniqueIndex(...).on(table.endUserId).where(sql\`end_user_id is not null and status in ('active', 'escalated')\`)`. If the schema builder cannot express the partial predicate in the installed version, add it in the generated SQL migration.

Why this works: an `end_user` already belongs to exactly one domain, so one open conversation per `end_user_id` is one open conversation per customer per domain, even when the domain changes its default agent.

Because `neon-http` has no interactive transactions, handle the race on conversation creation:

1. Select the open conversation for the end user.
2. If none, insert.
3. If the insert fails with Postgres `23505` on the partial index, re-select the open conversation and use it.

Do not create two open conversations just because two devices sent the first message at once.

Edge case: the dashboard can reopen a resolved/closed conversation. If that would create a second open conversation for the same customer, the unique index rejects the update. The status action should either close the other open conversation first or return a clear conflict. The normal widget path uses the open conversation, so this is an administrative edge case, but handle it explicitly.

`escalated` is included because a human handoff must still be visible and writable from the customer's other devices. The AI is paused while escalated, as today; a new message is recorded and does not get an AI reply until the conversation is resolved.

### 4.4 Migration

- Generate the next migration in `packages/database/drizzle/` (expected `0043_…sql`). Inspect the SQL. It must be additive only: `ALTER TABLE ... ADD COLUMN`, `CREATE TABLE`, `CREATE INDEX`.
- Apply it to a disposable Neon branch first. Existing code must continue to work with the migration applied.
- No backfill. Existing domains are `off`; existing conversations are anonymous (`end_user_id = null`).
- Deploy the migration **before** the code that uses it. Old code ignores the new columns/table.
- Do not use `drizzle-kit push` against production. Generate/inspect, then migrate.

---

## 5. Plan gating

In `services/api/src/plans/server.ts`:

- Add `identifiedChat: boolean` to `PlanLimits`.
- Values:
  - `free`: `false`
  - `standard` (Plus): `false`
  - `pro` (Business): `true`
  - `ultimate` (Enterprise): `true`
  - `custom`: `true`
- Add `planAllowsIdentifiedChat(plan: Plan): boolean` returning `getPlanLimits(plan).identifiedChat`.
- Use it in the identity endpoint, every identified chat request, and the dashboard settings response. The server is the source of truth; the UI only reflects it.

In `apps/web/lib/plan-features.ts`, add a row:

```ts
{
  label: () => "Signed-in customer chat",
  included: (limits) => limits.identifiedChat,
},
```

This renders the row on every pricing card: crossed out on Free/Plus, included on Business/Enterprise/Custom. The custom override already says "Everything in Enterprise"; no extra label needed.

Add tests for all five plans. Include a test that the row is included/excluded as expected.

---

## 6. Identity key + pass primitives

Create `services/api/src/identity/` (new module) and add exports to `services/api/package.json`:

```json
"./identity": "./src/identity/index.ts",
"./identity/*": "./src/identity/*.ts",
```

### 6.1 Key generation

`services/api/src/identity/token.ts`:

- `generateIdentityKey()`:
  - Raw: `zy_id_` + `randomBytes(32).toString("base64url")`.
  - Hash: `createHash("sha256").update(raw).digest("hex")`.
  - Prefix: first ~14 characters of the raw key, for display.
- `hashIdentityKey(raw)` returns the same SHA-256 hex.
- The raw key is returned **once** from the dashboard action. It is never stored, never logged, and never sent to the identity endpoint response.

### 6.2 Pass signing

Use `node:crypto` HMAC-SHA256, matching the existing portal-token style. No new dependency.

Token payload:

```json
{
  "v": 1,
  "domainId": "<uuid>",
  "endUserId": "<uuid>",
  "iat": 1710000000,
  "exp": 1710001800
}
```

- Do not put email, name, or `externalId` in the pass. The chat API looks up the end user by `endUserId`.
- Format: `base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload))`.
- Verify:
  - Decode and parse safely.
  - Recompute the signature and compare with `timingSafeEqual`.
  - Check `v === 1`.
  - Check `exp > now`.
  - Return `null` / a typed error on any failure.
- TTL: `30 * 60` seconds. Put the constant in one place.
- Secret: `IDENTITY_TOKEN_SECRET`.
  - Add to `apps/web/.env.example` and `turbo.json` `globalEnv`.
  - Read lazily inside sign/verify; throw a clear `IdentityConfigError` only when the feature is used. This keeps builds and environments that do not use the feature from failing.
  - Do not fall back to `BETTER_AUTH_SECRET`; a dedicated secret lets you rotate identity passes without invalidating auth sessions.

### 6.3 Tests

`services/api/src/identity/token.test.ts` (Vitest):

- Generated keys are unique, have the `zy_id_` prefix, and hash deterministically.
- A valid pass verifies with the same claims.
- A tampered payload fails.
- A tampered signature fails.
- An expired pass fails.
- A pass signed with a different secret fails.
- A pass for domain A does not verify as domain B when checked with the expected domain.
- No raw key appears in the token.

---

## 7. Identity token endpoint

### 7.1 Contract

`POST /api/chat/identity`

Request headers:

```http
Authorization: Bearer <per-domain identity key>
Content-Type: application/json
```

Request body:

```json
{
  "externalId": "host-user-123",
  "email": "customer@example.com",
  "name": "Ama"
}
```

- `externalId`: string, trimmed, 1–128 chars, required.
- `email`: optional valid email, max 320 chars.
- `name`: optional string, max 200 chars.
- Do not accept `domainId`, `endUserId`, or `plan` from the body. They are derived from the key/domain.

Success `200`:

```json
{
  "token": "<pass>",
  "expiresAt": "2026-01-01T00:30:00.000Z"
}
```

Headers: `Cache-Control: no-store`.

Errors:

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_BODY` | Zod validation fails. |
| 401 | `INVALID_IDENTITY_KEY` | No match for the hashed key. Generic message; do not reveal whether a domain exists. |
| 403 | `IDENTIFIED_CHAT_DISABLED` | Toggle is off or plan no longer allows the feature. |
| 403 | `PLAN_LIMIT_EXCEEDED` | Use the existing `PlanLimitError` shape if the plan gate needs a distinct message. |
| 429 | `RATE_LIMITED` | Per-domain token issuance limit. |
| 500 | `INTERNAL_ERROR` | Unexpected failure. |

### 7.2 Implementation

- `services/api/src/identity/server.ts`:
  - `resolveDomainByIdentityKey(rawKey)`: hash, look up `domains.identityKeyHash`, return domain or null. Use a generic failure.
  - `issueIdentityPass(rawKey, input)`:
    1. Resolve domain.
    2. Check `domain.identifiedChatEnabled`.
    3. Check `planAllowsIdentifiedChat(domain.plan)`.
    4. Upsert `end_users` by `(domainId, externalId)` with `onConflictDoUpdate`:
       - always update `lastSeenAt`;
       - update `email`/`name` only when provided (use `coalesce`/conditional SQL so a later request without an email does not erase it).
    5. Sign the pass.
    6. Return `{ token, expiresAt }`.
  - Do not log the raw key, the token, or the body. Log at most `{ domainId, endUserId }` if needed.
- `apps/web/app/api/chat/identity/route.ts`: route wiring, `runtime = "nodejs"`, no CORS headers. This endpoint is server-to-server; do not make it callable from a browser.
- Rate limit: reuse `chatRateLimiter` with `identity:${domain.id}`, e.g. 300/minute. Put the number in one constant. The point is to limit a leaked key, not to throttle normal logins.
- Update `apps/web/services/` wiring: create `identity-service.ts` or add the service to the existing chat service factory. Keep the route thin.

### 7.3 Tests

- Valid key + enabled plan + toggle on → token issued, end user created.
- Same `externalId` twice → same end user id, `lastSeenAt` updated, no duplicate.
- Different `externalId` → different end user.
- Unknown key → 401 generic.
- Toggle off → 403.
- Free/standard plan → 403.
- Invalid body → 400.
- Raw key never appears in the response or logs.
- A second request without email does not erase a previously stored email.

---

## 8. Chat API identity enforcement

This is the security-critical phase. The anonymous path must remain exactly as it is.

### 8.1 Shared request shape

- Public widget requests keep `x-embed-secret`.
- Identified requests add `Authorization: Bearer <pass>`.
- Add `authorization` to `CORS_HEADERS["Access-Control-Allow-Headers"]` in `services/api/src/chat/server.ts`.
- Do not accept a pass in the query string or body.

### 8.2 Resolving the caller

Add a helper in `services/api/src/chat/server.ts` (or a small shared helper):

```ts
async function resolveChatIdentity(chatService, request, domain) {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;

  const claims = verifyIdentityPass(header.slice(7));
  if (!claims) return { error: jsonError(401, "INVALID_IDENTITY_TOKEN", "...") };
  if (claims.domainId !== domain.id) return { error: jsonError(401, "INVALID_IDENTITY_TOKEN", "...") };

  // Effective gate: stored toggle AND current plan.
  if (!domain.identifiedChatEnabled || !planAllowsIdentifiedChat(domain.plan)) {
    return { error: jsonError(403, "IDENTIFIED_CHAT_DISABLED", "...") };
  }

  const endUser = await chatService.getEndUser(claims.endUserId, domain.id);
  if (!endUser) return { error: jsonError(401, "INVALID_IDENTITY_TOKEN", "...") };

  return { endUser };
}
```

- Expired pass → `401 IDENTITY_EXPIRED` so the widget can refresh.
- Invalid signature/format → `401 INVALID_IDENTITY_TOKEN`.
- Wrong domain → `401 INVALID_IDENTITY_TOKEN` (do not reveal that the pass is valid elsewhere).
- Toggle off or plan downgraded → `403 IDENTIFIED_CHAT_DISABLED`. The widget falls back to anonymous.
- Never trust `visitorId` as identity when a pass is present.

### 8.3 Conversation access rules

Add to `createChatService`:

- `getEndUser(id, domainId)` — scoped by domain.
- `findOpenConversationForEndUser(domainId, endUserId)` — join `agents` to enforce domain, filter `status IN ('active', 'escalated')`, newest first.
- `getConversationForEndUser(id, domainId, endUserId)` — join `agents`, require `conversations.endUserId = endUserId`.
- `findOrCreateConversationForEndUser({ domainId, endUserId, agentId })`:
  1. `findOpenConversationForEndUser`.
  2. If none, insert with `agentId`, `endUserId`, `visitorId: null`.
  3. On `23505`, re-select the open conversation and return the winner.
- A guard for identified conversations:
  - If `conversation.endUserId` is `null`, the existing domain/secret rules apply.
  - If `conversation.endUserId` is set, a matching pass for that end user is required.
  - If an identified conversation is requested without a matching pass, return `404 NOT_FOUND` (the existing code), not `403`. Do not confirm that someone else's conversation exists. Keeping the existing code also keeps the widget's stale-conversation retry working.

Apply that guard to every public path:

- `POST /api/chat` (send).
- `GET /api/chat?conversationId=…` (history).
- `GET /api/chat?conversationId=…&since=…&stream=1` (owner-reply stream).
- `POST /api/chat/escalate`.
- Any future public conversation endpoint.

### 8.4 Send flow

In `handleChatPost`:

1. Resolve domain by secret as today.
2. Resolve identity if `Authorization` is present.
3. If identity is present:
   - Use `endUserId` for the rate-limit key: `chat:${domain.id}:user:${endUserId}`.
   - If `body.conversationId` is present, require `getConversationForEndUser(...)`.
   - If absent, check the daily conversation limit (same as today), then `findOrCreateConversationForEndUser(...)`.
   - Insert the message. Keep `visitorId` out of the identified conversation row (or store it only if the existing schema requires it; preferably `null`).
4. If no identity, keep the current `visitorId` + `findOrCreateConversation` path unchanged.
5. For an identified conversation, re-fetch and check `status` as today; the escalated pause behavior is unchanged.
6. If the supplied identified conversation is resolved/closed and another open conversation exists for the end user, return `404 NOT_FOUND` (the widget retries without the stale id) or use the open conversation. Do not let the reopen update collide with the partial unique index.

### 8.5 History flow

Modify `apps/web/app/api/chat/route.ts`:

```ts
const url = new URL(request.url);
const wantsHistory =
  url.searchParams.get("history") === "1" ||
  Boolean(url.searchParams.get("conversationId"));

if (!wantsHistory) return handleChatConfig(...);
return handleChatHistory(...);
```

Modify `handleChatHistory`:

- If `Authorization` is present:
  - Resolve domain + identity.
  - If `conversationId` is present, use `getConversationForEndUser`.
  - If absent, use `findOpenConversationForEndUser`.
  - If there is no open conversation, return:
    ```json
    {
      "conversationId": null,
      "mode": "visitor",
      "conversation": null,
      "serverTime": "…",
      "messages": []
    }
    ```
  - The widget then shows its greeting. The first send creates the conversation.
- If no `Authorization` and a `conversationId` is present, keep the current embed-secret path **but** reject if the resolved conversation has `endUserId != null`. This closes the hole where an anonymous caller reads an identified conversation by guessing its id.
- If no `Authorization` and no `conversationId` (i.e. `history=1`), return 401; only identified callers can ask for "my history."
- The `since` delta stream follows the same ownership guard.

### 8.6 Config flow

`handleChatConfig` adds:

```ts
identifiedChatEnabled: Boolean(
  domain.identifiedChatEnabled && planAllowsIdentifiedChat(domain.plan),
),
```

This is a public boolean, not the key. The widget uses it to know whether to attempt identified history. The dashboard preview and anonymous visitors just see `false` or ignore it.

### 8.7 Escalation flow

`handleChatEscalate` must use the same guard:

- If the conversation has `endUserId`, require a matching pass.
- If it is anonymous, keep the current behavior.

This prevents an anonymous browser from causing a human handoff on someone else's identified thread.

### 8.8 Tests

Add to `services/api/src/chat/` tests (fake DB or a disposable branch):

- Anonymous send/history/escalate still works unchanged.
- Identified send creates an `end_user` conversation and uses the end-user rate key.
- Identified history with no conversation returns the open conversation on device 2.
- Identified history with no open conversation returns empty.
- User B's pass cannot read or send to User A's conversation (404).
- No pass + User A's identified conversationId → 404.
- Wrong-domain pass → 401.
- Expired pass → 401 `IDENTITY_EXPIRED`.
- Toggle off / plan downgraded → 403; no data deleted.
- Identified conversation with `visitorId` still cannot be claimed by an anonymous caller.
- Escalation on an identified conversation requires the matching pass.

---

## 9. Widget core

`packages/widget-core/src/transport.ts`:

- Add `identityToken?: string | null` to `TransportConfig`.
- In the request helper, add `Authorization: Bearer <token>` when present. Keep `x-embed-secret` on every request.
- CORS already needs `authorization` (Phase 6).

`packages/widget-core/src/session.ts`:

- Add `identityToken?: string | null` to `SessionConfig`.
- Add `setIdentityToken(token: string | null): void` to `Session`.
- Track `identityToken` in a mutable variable; the transport reads it through a getter or the session recreates the transport headers.
- **Do not persist the pass in `localStorage`.**
- **Do not read/write the `conversation` store key when an identity token is present.** The server is the source of truth for the open conversation. This prevents a stale conversation id from leaking across user switches on the same browser.
- `loadHistory()`:
  - If an identity token is present, call `GET ${CHAT_PATH}?history=1` (no conversationId).
  - Otherwise, keep the current conversationId path.
  - If the response includes `conversation.id`, set `conversationId` in memory. Do not persist it for identified sessions.
- `send()`:
  - If an identity token is present and no conversation id is known, omit `conversationId`; the server finds/creates the open conversation.
  - Do not read the anonymous conversation id from the store for an identified session.
  - On `done`, only save `conversationId` to the store when anonymous.
  - On `StaleConversationError`, clear the in-memory id and retry once as today; the server resolves the open conversation.
- `listenForOwnerReplies()`:
  - The transport adds Authorization automatically; no separate API.
- `loadConfig()`:
  - It is harmless to send Authorization; the config handler ignores it. Keep the transport simple and send it on every request.

`packages/widget-core/src/types.ts`:

- Add `identifiedChatEnabled?: boolean` to `AgentConfig`.
- `HistoryResponse` already allows `conversation: null`; keep it.

Verification:

- Unit-test or manually assert that an identified session never writes the pass to `localStorage` and never reuses the anonymous conversation id.
- Existing anonymous behavior stays the same.

---

## 10. Widget shells

### 10.1 Custom element (`apps/web/widget/engine.js`)

Add:

- `this._identityToken = null`.
- `identify(token)` public method:
  - Store the token in memory.
  - Recreate/reset the session with the token.
  - Clear the message area, reset conversation state, stop owner-reply listening, and run `_init()` again.
  - Do not write the token to `localStorage`.
- `clearIdentity()` public method: same reset with `null`.
- `_createSession()` passes `identityToken: this._identityToken`.
- On `IDENTITY_EXPIRED`, dispatch a `ziyarn:identity-expired` `CustomEvent` on the element, clear the identity, and let the host decide whether to fetch a new pass. Do not silently keep using the expired pass.
- If the host wants to avoid a brief anonymous load, it can fetch the pass before rendering the widget and call `identify` immediately. Document this; no new attribute is needed.

### 10.2 React component (`apps/web/components/widget/chat-widget.tsx`)

- Add `identityToken?: string | null` and `onIdentityExpired?: () => void` props.
- Pass `identityToken` to `createSession`.
- Add `identityToken` to the effect dependency list **only if** the session is recreated on user switch. For a token refresh with the same customer, prefer `session.setIdentityToken(token)` so the chat is not torn down. Either way, login/logout must reset the visible history.
- On `IDENTITY_EXPIRED`, call `onIdentityExpired` and clear the session identity. The shell can show "Sign in again to see your history."
- The dashboard preview (`mode="preview"`) stays anonymous; no token.

### 10.3 React wrapper (`apps/web/components/widget/zy-widget.tsx`)

- Add `identityToken?: string | null`.
- Use a ref to the custom element and an effect:
  ```ts
  useEffect(() => {
    const element = ref.current as (HTMLElement & {
      identify?: (token: string) => void;
      clearIdentity?: () => void;
    }) | null;
    if (!element) return;
    if (identityToken) element.identify?.(identityToken);
    else element.clearIdentity?.();
  }, [identityToken]);
  ```
- Do not render the pass into a `data-*` attribute. It would end up in server-rendered/cached HTML. Keep it in memory.

### 10.4 Modern Sleek iframe

The iframe is served from the Ziyarn origin, so it cannot read the host's memory directly. Pass the token with `postMessage`, never in the iframe URL.

- `apps/web/components/widget/sleek-embed.tsx`:
  - Add `identityToken` state. Listen for `message` events.
  - Accept only `event.source === window.parent`.
  - Handle `{ type: "ziyarn:identity", token: string | null }`.
  - Pass the token to `ChatWidget`.
  - On `IDENTITY_EXPIRED`, post `{ type: "ziyarn:identity-expired" }` to `window.parent` (target `*` is fine for this non-sensitive signal; the parent verifies the source).
- `engine.js` when it creates the Sleek iframe:
  - On iframe `load`, post the current token to `iframe.contentWindow` with target origin = the Ziyarn origin.
  - On `identify` / `clearIdentity`, post the new value if the iframe exists.
  - Listen for `ziyarn:identity-expired` from the iframe, verify `event.source === iframe.contentWindow`, then dispatch the event on the host element.
- The iframe page opened directly (not embedded) has no parent token and stays anonymous.

### 10.5 Build

- Run `pnpm --filter web build:widget` to regenerate `apps/web/public/widget.js`.
- Run `pnpm --filter web check-widget` to confirm the committed output is fresh.
- Never hand-edit `public/widget.js`.

### 10.6 Widget tests

Extend `apps/web/scripts/widget-e2e.mjs` or add Playwright coverage:

- Anonymous flow still works.
- A fake identity endpoint returns a pass; the widget sends `Authorization` on history/send.
- Two browser contexts with the same customer pass see the same open conversation.
- A different customer pass sees only its own history.
- `clearIdentity()` removes the previous customer's messages and does not show them again.
- Toggle-off response falls back to anonymous without showing the old identified history.

---

## 11. Dashboard: toggle + key

### 11.1 Service methods (`services/api/src/domains/server.ts`)

Add to `createDomainsService`:

```ts
getIdentitySettings(id, headers): Promise<{
  enabled: boolean;          // stored toggle
  effectiveEnabled: boolean; // stored && plan
  planAllows: boolean;
  hasKey: boolean;
  keyPrefix: string | null;
  keyCreatedAt: string | null;
  canManage: boolean;        // owner/admin
}>
```

- Use `requireDomainAccess` for read access. Any member may see the state; the key prefix is not sensitive.
- `canManage` = `canManageWorkspace(workspaceRole)`.

```ts
setIdentifiedChatEnabled(id, enabled, headers): Promise<{
  enabled: boolean;
  key?: string; // raw key only when a new key was generated
}>
```

- Require `canManageWorkspace`; throw `forbidden()` for members/viewers.
- If enabling and the plan does not allow it, throw `PlanLimitError` (403/`PLAN_LIMIT_EXCEEDED`).
- If enabling and `identity_key_hash` is null, generate a key, store hash/prefix/createdAt, return the raw key once.
- If disabling, set `identified_chat_enabled = false`; do not delete the key or data.
- Revalidate the dashboard path after the mutation.

```ts
rotateIdentityKey(id, headers): Promise<{ key: string; prefix: string }>
```

- Require owner/admin.
- Generate and overwrite hash/prefix/createdAt.
- Return the raw key once.
- Do not require the feature to be enabled.
- Document that existing passes expire within 30 minutes and can be invalidated immediately by disabling the feature.

**Do not add these fields to `updateDomainSchema`.** The normal domain update path allows members; this toggle must not.

### 11.2 Server actions

Create `apps/web/lib/actions/domain-identity.ts`:

- `"use server"`.
- `setIdentifiedChatEnabledAction(domainId, enabled)`.
- `rotateIdentityKeyAction(domainId)`.
- Read `headers()` and call the service.
- Reuse the existing error-to-result pattern from `apps/web/lib/actions/domains.ts`. Return `{ ok: true, ... }` or `{ ok: false, error }`.
- Never log the raw key. Return it only to the caller so the client can show it once.
- Call `revalidatePath(APP_ROUTES.DASHBOARD_DOMAINS)`.

### 11.3 UI component

Create `apps/web/components/domains/identified-chat-settings.tsx` (client):

- Props: `domainId`, `plan`, `settings` (from `getIdentitySettings`).
- Use the existing `Switch`, `Button`, `Card`, `Dialog`, and `CopySecretField` components. There is no `AlertDialog` in `@repo/ui`; use `Dialog` for the one-time key and rotation confirmation.
- States:
  - Plan not included: show "Available on Business and above" + upgrade link. Switch disabled.
  - Plan included, no key: "Turn on to generate a key."
  - Off: "Off — visitors chat anonymously."
  - On: "On — customers keep their chat across devices." Show prefix + created date.
  - Paused by plan: "Paused — your plan no longer includes signed-in customer chat." Keep the switch off/disabled and show upgrade.
- If `!settings.canManage`: show a read-only status and "Only owners and admins can change this."
- On enable:
  - Call the action.
  - If it returns a `key`, open a dialog: "Copy this key now. It will not be shown again." Use `CopySecretField`; clear the raw key from state when the dialog closes.
- On rotate:
  - Confirm dialog: "Existing sites using the old key will stop issuing passes."
  - Call the action; show the new key once.
- Add a short "How to connect" link to the docs page. Do not dump the whole integration guide into the settings panel.
- Do not display the key in a server component prop or URL.

### 11.4 Page wiring

In `apps/web/app/dashboard/domains/page.tsx`:

- When `tab === "settings"`, fetch `domainsService.getIdentitySettings(domain.id, requestHeaders)` in the existing `Promise.all`.
- Pass the result to `DomainSettingsPanel`.
- In `DomainSettingsPanel`, render `<IdentifiedChatSettings ... />` near the widget/chat settings section, before the embed secret.
- The panel is a server component; the new settings component is the client boundary.

### 11.5 UI tests / manual checks

- Owner sees an enabled switch; admin sees it; member sees a disabled switch with the role note; viewer cannot reach a mutation.
- Enabling without a key generates one and shows it once.
- Closing the dialog and reloading does not reveal the key again.
- Rotating changes the prefix; old key fails at the identity endpoint.
- Plan not included shows the upgrade CTA and no key generation.
- A downgraded domain shows "Paused" but keeps history.
- Identified conversations have `visitorId = null`; the existing conversation list will show a blank visitor label. Add a left join to `end_users` and display `name ?? email ?? externalId` in the list/detail header, or explicitly accept the blank for v1. Recommended: display it — support needs to know who they are talking to.

---

## 12. Docs and pricing copy

Add `apps/web/content/docs/identified-customer-chat.mdx` and add it to `apps/web/content/docs/meta.json` under **Widget**.

Cover:

- What the feature does and which plans include it.
- The trust model: host owns login; Ziyarn receives a short-lived pass.
- Setup:
  1. Enable in **Domains → Settings** and copy the identity key once.
  2. Store it in the host server's secret manager, e.g. `ZIYARN_IDENTITY_KEY`. Never put it in client code.
  3. Add a host server endpoint that authenticates the customer and calls `POST /api/chat/identity`. Cache the pass per customer until near expiry; never cache one pass globally or share it between users. Do not call the identity endpoint on every widget render.
  4. Pass the returned token to the widget with `identify(token)` / the React `identityToken` prop.
  5. Call `clearIdentity()` on logout.
- Code examples:
  - Next.js App Router host route (server-only fetch).
  - Vanilla JS client token fetch + `identify`.
  - React `ZyWidget` / `ChatWidget` usage.
  - Modern Sleek note: the token is passed by `postMessage`, not the iframe URL.
- Error codes table from section 7.1 and 8.2.
- Security notes:
  - The identity key is private; the embed secret is public.
  - Use the host's stable user id as `externalId`; do not change it.
  - The pass is short-lived; refresh it on expiry.
  - Do not cache identity tokens in HTML or a CDN.
- CSP note: the widget's API origin must be allowed in `connect-src`; Sleek also needs `frame-src`.
- Behaviour on logout, plan downgrade, and feature off.

Update:

- `apps/web/content/docs/widget.mdx`: add an "Signed-in customers" section linking to the new page; mention `identify()`/`clearIdentity()`.
- `apps/web/content/docs/domains.mdx`: mention the settings toggle and owner/admin restriction.
- `apps/web/content/docs/api-reference.mdx`: add `POST /api/chat/identity` and the `Authorization` header on chat/history.
- `apps/web/content/docs/billing.mdx`: add the feature to the Business/Enterprise rows if the page lists features.

Pricing copy:

- The `plan-features.ts` row is the source of truth. Do not duplicate "signed-in chat" text in a static pricing component.
- If the pricing page has a feature FAQ, add one sentence that it requires host-site integration, not a Ziyarn login.

---

## 13. Safe implementation order

Follow this order. Each phase leaves the product working. The feature is dormant until Phase 11.

### Phase 0 — Confirm and prepare

- [x] Confirm the open decisions in section 15. Recommended defaults are in section 2.
- [x] If the first-domain auto-agent changes are still uncommitted, separate them before starting. Phase 11 adds methods to the same `services/api/src/domains/server.ts`; keeping the two changes apart makes review and rollback easier.
- [x] Add `IDENTITY_TOKEN_SECRET` to `apps/web/.env.example` and `turbo.json` `globalEnv`; add it to the local `apps/web/.env` with a random value.
- [x] Create a disposable Neon branch for migration/service tests (`identified-chat-test`, `br-crimson-cell-agca2asa`).
- [x] Run the current baseline: API tests, web tests, typechecks, lint. Record the passing state.

**Gate:** baseline is green before any change.

### Phase 1 — Database (additive, backward compatible)

- [x] Add the `domains` columns/index.
- [x] Add `end_users`.
- [x] Add `conversations.end_user_id` + index + partial unique index.
- [x] Generate the migration; inspect every statement. (`0043_identified_customer_chat.sql` is hand-written because the Drizzle journal stops at 0022 and `drizzle-kit generate` produced a full-schema migration; the new SQL was applied to the disposable branch and its indexes/cascade were checked.)
- [x] Apply to the disposable branch; run the app's existing tests against it.
- [x] Confirm old code starts and anonymous chat still works with the migration applied.

**Gate:** migration is additive; no old column changed; old code still works.

### Phase 2 — Plan gate (inert)

- [x] Add `identifiedChat` to `PlanLimits` and the five plan values.
- [x] Add `planAllowsIdentifiedChat`.
- [x] Add the pricing feature row.
- [x] Add plan tests.

**Gate:** typecheck/lint/tests pass. No user-visible behavior changes yet.

### Phase 3 — Identity primitives (pure, no routes)

- [x] Add `services/api/src/identity/token.ts` (key gen/hash, sign/verify, TTL).
- [x] Add the package exports.
- [x] Add token/key tests.
- [x] Add the env secret reader with a clear lazy error.

**Gate:** token tests pass; no route or UI uses it yet.

### Phase 4 — End-user and conversation scoping (server, no HTTP)

- [x] Add `getEndUser`, `findOpenConversationForEndUser`, `getConversationForEndUser`, `findOrCreateConversationForEndUser`.
- [x] Handle the `23505` race by re-selecting.
- [x] Update `setConversationStatusForMember` (and any other reopen path) to check for an existing open identified conversation and return a clear conflict, or close the other one first. Do not let a raw unique-index error become a 500.
- [x] Add the identified-conversation guard helper. (Phase 6.)
- [ ] Add service tests with a fake DB or the disposable branch. (Manual branch checks covered the partial index and cascade; HTTP-path tests land in Phase 6.)
- [x] Confirm the existing anonymous service methods are untouched.

**Gate:** scoping tests pass; no public endpoint changes yet.

### Phase 5 — Identity endpoint (dormant)

- [x] Add `services/api/src/identity/server.ts` (`resolveDomainByIdentityKey`, `issueIdentityPass`).
- [x] Add `apps/web/app/api/chat/identity/route.ts`.
- [x] Add the per-domain issuance rate limit.
- [x] Add endpoint tests.
- [ ] Manual curl on the disposable branch with a test key. (Service tests cover issuance, profile preservation, unknown/disabled/downgraded domains, rate limits, and token claims.)

**Gate:** endpoint works when called directly; no domain has a key/toggle on yet, so users see no change.

### Phase 6 — Chat API enforcement (dormant but critical)

- [x] Add `authorization` to CORS.
- [x] Add identity resolution + toggle/plan checks.
- [x] Add end-user scoping to send, history, delta stream, and escalate.
- [x] Add `history=1` handling in `apps/web/app/api/chat/route.ts`.
- [x] Add `identifiedChatEnabled` to config.
- [x] Add the no-pass identified-conversation rejection.
- [x] Add the test matrix from 8.8.

**Gate:** anonymous tests unchanged; cross-user tests return 404; expired/disabled paths are correct.

### Phase 7 — Widget core (dormant)

- [x] Add `identityToken` to the transport/session.
- [x] Add `setIdentityToken`.
- [x] Identified history uses `history=1` and never reads/writes the anonymous conversation store.
- [x] Identified send never reuses an anonymous conversation id.
- [x] Add `identifiedChatEnabled` to `AgentConfig`.
- [x] Tests/manual checks for no localStorage token and no stale conversation reuse. (Widget E2E covers the token and history behavior.)

**Gate:** the widget compiles and anonymous behavior is unchanged. No host passes a token yet.

### Phase 8 — Widget shells (dormant)

- [x] Add `identify`/`clearIdentity` to `engine.js`.
- [x] Add identity props to `ChatWidget` and `ZyWidget`.
- [x] Add Sleek iframe `postMessage` handling.
- [x] Handle `IDENTITY_EXPIRED` and dispatch the host event.
- [x] Build `public/widget.js` and run the widget check.
- [x] Add the E2E scenarios with a fake token endpoint. (42/42 checks pass.)

**Gate:** widget E2E passes; anonymous widget still works; no production site passes a token yet.

### Phase 9 — Dashboard settings (the first user-visible switch)

- [x] Add `getIdentitySettings`, `setIdentifiedChatEnabled`, `rotateIdentityKey` to the domains service.
- [x] Enforce owner/admin for mutations; do not touch `updateDomainSchema`.
- [x] Add the server actions.
- [x] Add `IdentifiedChatSettings`.
- [x] Wire the settings page.
- [ ] Test owner/admin/member/viewer behavior and the one-time key dialog. (Service tests cover roles and key generation; live dashboard click-through remains.)
- [x] Test plan-not-included and paused states. (Service tests cover the plan gate and effective state.)
- [x] Decide the conversation-list label for identified chats (`visitorId` is null): show `end_users.name ?? email ?? externalId`, or accept the blank for v1.

**Gate:** an owner can enable a Business test domain, generate a key, and see the docs link. Nothing is enabled for real customers until the host integration is ready.

### Phase 10 — Docs and examples

- [x] Add the new docs page and navigation entry.
- [x] Update widget/domains/api-reference/billing docs.
- [x] Add the host server example and the client `identify` example.
- [x] Add the error-code table and CSP/security notes.
- [x] Verify the docs build. (Production build completed on the resource-limited command.)

**Gate:** a developer who has never seen the repo can integrate from the docs alone.

### Phase 11 — Hardening and launch

- [ ] Run the full test matrix (section 14).
- [x] Run typecheck, lint, widget check, web build, and E2E on a disposable branch.
  - Done: API `407 passed | 11 skipped`, web `65 passed`, widget E2E `42/42`, browser E2E `6 passed` on the disposable branch, production build completed, typecheck and lint clean.
- [ ] Security review (section 16).
- [x] Add the end-user deletion/anonymisation operation and document it.
  - Done: `deleteEndUser` hard-deletes (conversations/messages cascade); `anonymiseEndUser` clears email/name and rotates the external id but keeps the transcript. Both are owner/admin-only, exposed as `DELETE`/`PATCH /api/domains/{domainId}/end-users/{endUserId}`, covered by service tests, and documented in the signed-in customer chat docs.
- [ ] Deploy the migration to production; confirm old code still works.
- [x] Deploy the API and widget.
  - Done: production `/api/health` reports `54cb501`; the identified-chat code is dormant until a domain is enabled.
- [ ] Enable on one internal test domain; run the two-device check.
- [ ] Enable for a friendly customer; watch errors.
- [ ] Announce/document. Keep the rollback path ready.

**Gate:** two devices, same customer → same history; different customer → no history; off/downgrade → anonymous; all tests green.

### Suggested commit checkpoints

If you commit as you go, keep the phases separable:

1. Migration only.
2. Plan gate only.
3. Identity primitives + tests.
4. End-user/conversation scoping + tests.
5. Identity endpoint + tests.
6. Chat enforcement + tests.
7. Widget core + shells + built `public/widget.js`.
8. Dashboard settings + conversation-list label.
9. Docs.
10. Launch enablement (config/toggle), separate from code.

Do not combine the migration, chat enforcement, and dashboard switch in one commit. If something leaks, you want to disable the switch without reverting the data model.

### Verification commands

Run these after each phase that touches the relevant area. Use the resource-limited pattern from `AGENTS.md` for builds and dev servers.

```bash
pnpm --filter @repo/api check-types
pnpm --filter web check-types
pnpm --filter web lint
pnpm --filter web test
pnpm --filter web build:widget
pnpm --filter web check-widget
pnpm --filter web test:widget          # Chrome custom-element E2E
E2E_DATABASE_URL=<disposable-branch> pnpm test:e2e
NODE_OPTIONS="--max-old-space-size=3072" taskset -c 0-2 pnpm --filter web build
```

Stop the port-3000 dev server before `pnpm test:e2e`; the suite starts its own server on port 3100. Never run migrations against production from a test command.

---

## 14. Test matrix

| # | Scenario | Expected |
|---|---|---|
| 1 | Feature off, anonymous visitor | Chat works exactly as today; config `identifiedChatEnabled: false`. |
| 2 | Feature off, caller sends a pass | 403 `IDENTIFIED_CHAT_DISABLED`; no identified history. |
| 3 | Feature on, valid key | Token issued; end user created/updated. |
| 4 | Same `externalId` on device 2 | Same end user; same open conversation; history visible. |
| 5 | Different `externalId` | Separate end user/conversation; cannot read the other. |
| 6 | No pass + identified conversationId | 404, not the messages. |
| 7 | Pass for domain A on domain B | 401; no cross-domain access. |
| 8 | Expired pass | 401 `IDENTITY_EXPIRED`; widget clears identity and falls back. |
| 9 | Toggle off | 403; widget falls back to anonymous; data kept. |
| 10 | Downgrade to Free/Plus | 403; data kept; upgrade restores. |
| 11 | Member tries to toggle/rotate | Forbidden; owner/admin succeeds. |
| 12 | Key rotation | Old key 401; new key works; existing passes expire within 30 min. |
| 13 | Conversation resolved/closed | Next history has no open conversation; first send creates a new one; old thread remains in dashboard. |
| 14 | Escalation on identified conversation | Owner reply visible on both devices; anonymous caller cannot escalate it. |
| 15 | Anonymous conversation after login | Not merged; identified history is separate. |
| 16 | Logout / `clearIdentity` | Identified messages disappear; anonymous flow works. |
| 17 | Secret/key exposure check | No raw key/token in logs, URLs, `localStorage`, error bodies, or iframe URLs. |
| 18 | Full build | Typecheck, lint, unit tests, widget check, web build pass. |

### 14.1 Automated coverage

| Scenario | Test / evidence |
|---|---|
| 1–2 | `chat/server.test.ts` anonymous chat; `identity-enforcement.test.ts` toggle-off pass rejection. |
| 3, 5 | `identity/server.test.ts` pass issuance + same/different external id; `chat/identity-enforcement.test.ts` end-user scoping. |
| 4 | Partial: identity upsert test + widget E2E identified history. The two-device check remains manual. |
| 6–10 | `identity-enforcement.test.ts` anonymous/identified read, send, escalate, stream, wrong domain, expiry, toggle-off, downgrade. |
| 11–12 | `domains/server.test.ts` owner/admin/member/viewer + key rotation. |
| 13 | `chat/server.ts` open-conversation query filters `active`/`escalated`; no dedicated test yet. |
| 14 | `identity-enforcement.test.ts` anonymous escalation blocked; owner reply shares the existing conversation path. |
| 15–16 | Widget E2E identified history, `clearIdentity`, no anonymous merge. |
| 17 | `identity/token.test.ts` claims shape; widget E2E `localStorage` assertion; iframe source check in `widget/engine.js`. |
| 18 | Run the commands in the verification section on the release commit. |

Scenarios 4 (two devices), 13 (resolved-then-new), and the live key-display
click-through still need a manual pass before launch.

---

## 15. Open decisions

Confirm before Phase 1. The recommended answer is in parentheses.

1. **One thread or multiple conversations?** (One open thread per customer per domain. Multiple conversations is a later phase; the schema can support it by removing the partial unique index and adding a conversation list.)
2. **Who can read identified chats in the dashboard?** (Keep today's owner/admin/member read + viewer read-only. If identified chats should be owner/admin-only, gate the conversations pages separately.)
3. **Per-plan customer cap?** (No cap in v1; boolean gate. Add `maxIdentifiedCustomers` later if pricing needs it.)
4. **Token lifetime and refresh UX?** (30 minutes. Host calls `identify(newToken)` on `ziyarn:identity-expired`; the widget must not silently continue with an expired pass.)
5. **Data retention/deletion.** (Keep data on off/downgrade. Provide an owner/admin deletion operation that cascades end user → conversations → messages. Define the retention period before public launch.)
6. **Should the widget show a "signed in" indicator or a "history" icon?** (Not required for v1; the history simply appears. Add only if user testing asks for it.)
7. **Should the host be able to send a display name/email change on every token request?** (Yes; upsert updates them when provided, preserves them when omitted.)

---

## 16. Security review checklist

Before launch, verify each item:

- [x] The raw identity key exists only in the one-time action response and the host server's secret store. It is never in the browser bundle, a `data-*` attribute, a URL, `localStorage`, or logs.
  - Evidence: `generateIdentityKey` returns the raw value once; `rotateIdentityKey`/enable responses only; `identity/token.test.ts` asserts the pass does not contain the key; widget E2E asserts the pass is not in `localStorage`.
- [x] Identity keys are stored as SHA-256 hashes, not plaintext.
  - Evidence: `identity/token.ts` + `token.test.ts`.
- [x] Passes are HMAC-signed, domain-bound, 30-minute, and checked with `timingSafeEqual`.
  - Evidence: `identity/token.test.ts` covers tampering, expiry, wrong domain, wrong secret, and malformed tokens.
- [x] The pass is sent only in `Authorization`; never query/body/URL.
  - Evidence: `resolveChatIdentity` reads only `authorization`; widget core sends the header; no token in the iframe URL.
- [x] CORS allows `authorization` on the public chat API; the identity endpoint has no CORS and is server-to-server.
  - Evidence: `chat` CORS headers and the identity route's documented no-CORS contract.
- [x] The effective gate is `toggle && plan`, checked at token issuance and every identified chat request.
  - Evidence: `identity/server.test.ts` disabled/downgrade cases; `identity-enforcement.test.ts` toggle/downgrade cases.
- [x] Every read/write/escalate/stream path enforces `endUserId` ownership when the conversation is identified.
  - Evidence: `identity-enforcement.test.ts` send, history, escalation, and stream cases (stream added).
- [x] An anonymous caller cannot read, send to, or escalate an identified conversation.
  - Evidence: `identity-enforcement.test.ts` covers all three.
- [x] A pass for one domain cannot access another domain's conversation.
  - Evidence: `identity-enforcement.test.ts` wrong-domain pass returns `401 INVALID_IDENTITY_TOKEN`.
- [x] `visitorId` is ignored for scoping whenever a pass is present.
  - Evidence: send test passes both a token and `visitorId`, and the service uses the end-user conversation path.
- [x] Identified conversation ids are not persisted in `localStorage`, so a user switch cannot reuse them.
  - Evidence: `widget-core/src/session.ts` saves the conversation id only when `identityToken` is absent; widget E2E `clearIdentity` check.
- [x] The iframe receives the pass by `postMessage`, checks `event.source`, and never puts it in the iframe URL.
  - Evidence: `widget/engine.js` identity handshake and source check.
- [x] The widget never logs the pass and never places it in `data-*`, a URL, or `localStorage`.
  - Evidence: widget E2E storage assertion; engine keeps the pass in memory.
- [x] Off/downgrade stops new identified sessions and does not delete data.
  - Evidence: identity/chat tests assert `403`; no delete path runs.
- [x] Deletion cascades correctly; the support procedure is documented.
  - Evidence: `end_users → conversations → messages` foreign keys cascade; `deleteEndUser`/`anonymiseEndUser` + API route + docs page.
- [x] No PII beyond ids is in the pass; email/name live only in `end_users`.
  - Evidence: `token.test.ts` claims shape; `issuePass` stores profile fields only on the end-user row.
- [x] Rate limits are per end user for chat and per domain for token issuance.
  - Evidence: send test asserts `chat:{domainId}:user:{endUserId}`; identity test asserts `identity:{domainId}`.
- [x] Error responses do not reveal whether another customer's conversation exists.
  - Evidence: cross-customer send/history/stream/escalate all return `404 NOT_FOUND`.

### Risks and mitigations

| Risk | Mitigation |
|---|---|
| Cross-customer data leak | Every identified path checks `endUserId` + domain; 404 on mismatch; tests for history/send/escalate/stream. |
| Stale conversation id reused after a user switch | Identified sessions never read/write the anonymous `conversation` localStorage key. |
| Identity key leak | Store only a hash; show the raw key once; rotate immediately; rate-limit token issuance. |
| Pass theft via XSS on the host page | 30-minute TTL; pass only in memory; no localStorage/URL; host CSP and standard XSS hygiene. |
| Token expires mid-chat | `IDENTITY_EXPIRED` event; host fetches a fresh pass and calls `identify`; documented. |
| `domain.plan` is stale relative to the workspace plan | This matches existing widget gating, but confirm billing updates domain rows on upgrade/downgrade. If it does not, switch the gate to `resolveWorkspacePlan` or sync the rows. |
| Two devices create two threads | Partial unique index + `23505` retry; `findOpenConversationForEndUser`. |
| A resolved conversation is reopened while another is open | Unique index rejects it; status action returns a conflict or closes the other open conversation first. |
| Host uses an unstable `externalId` | Document that it must be the host's stable user id; changing it creates a new end user and loses history. |
| Host integration is too complex | Provide a copy-paste server route, client snippet, and error table; keep the endpoint to one call. |
| PII retention/deletion | `end_users` stores only optional email/name; cascade delete through conversations; documented support procedure. |

---

## 17. Deploy and rollback

### Deploy order

1. Database migration (additive).
2. API (identity endpoint + chat enforcement) — dormant because no domain has a key/toggle.
3. Widget (`public/widget.js` + core) — dormant because no host passes a token.
4. Dashboard settings — the first switch an owner can turn on.
5. Docs/examples.
6. Enable one test domain, then a friendly customer.

Do **not** ship the dashboard toggle before the API and widget are live. Otherwise an owner can turn on a feature the deployed code cannot serve.

### Rollback

- **Feature problem:** turn the domain toggle off, or downgrade the plan. Anonymous chat continues; data is kept.
- **Widget problem:** revert the widget changes and `public/widget.js`. Old widgets ignore the new pass; identified conversations remain in the dashboard.
- **API problem:** disable the toggle. The anonymous path is unchanged.
- **Leaked key:** rotate the key immediately. Old passes expire within 30 minutes; disable the toggle to stop new ones now.
- **Migration problem:** the new table/columns are additive; old code ignores them. Do not drop them while identified data exists.

---

## 18. Definition of done

- A Business/Enterprise/Custom domain owner can enable signed-in customer chat and sees a one-time identity key.
- A host site can exchange that key for a pass for its logged-in customer.
- The customer chats on device A, opens device B, signs in, and sees the same open conversation and messages.
- A different customer on the same domain cannot see that history.
- The owner can turn the feature off; the widget falls back to anonymous and the data is kept.
- A plan downgrade pauses new identified sessions without deleting data; an upgrade resumes.
- Anonymous chat, escalation, and owner replies still work.
- Unit, service, widget E2E, typecheck, lint, and build gates pass.
- The docs explain the integration, security model, error codes, and logout/refresh behaviour.

---

## 19. Future extensions (not v1)

- Conversation list / "new chat" (multiple threads per customer).
- Live message sync across open tabs.
- Auto-link an anonymous conversation to a customer after login.
- Per-plan `maxIdentifiedCustomers`, usage reporting, and billing overage.
- Customer profile screen with conversations and deletion.
- Ziyarn-hosted customer login for sites that do not have one.
- Additional identity providers (signed OIDC token instead of the exchange endpoint).
