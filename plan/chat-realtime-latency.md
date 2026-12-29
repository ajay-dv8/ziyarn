# Chat realtime + AI latency fix

## Goal

- Human agent replies appear in the customer widget without a refresh.
- Widget AI replies start sooner and finish faster, without adding paid infrastructure.

## Root causes found

### Realtime

1. `services/api/src/chat/server.ts` ends every owner-reply SSE poll with
   `done.serverTime = new Date()` (application server clock). The widget
   (`packages/widget-core/src/session.ts`) and dashboard
   (`apps/web/components/conversations/conversations-page.tsx`) use that value
   as the next `since` cursor. Message `createdAt` values come from the
   database. Any message created between the last query and that timestamp, or
   while the app clock is ahead of the database clock, is skipped until a
   refresh.
2. `session.ts` returns before saving the owner handler when `conversationId`
   or `lastMessageAt` is not ready. The custom widget also starts listening
   after history only when the conversation is `escalated`, so an owner reply
   to an active chat after a refresh is not streamed.
3. The dashboard reconnects on every message instead of after the poll closes.

### AI latency

1. The default platform model is `gemini-3.6-flash`. A probe with the configured
   key hung for 20 s twice. `gemini-3.8-flash` and `gemini-flash-latest`
   returned 503 high demand. `gemini-3.5-flash-lite` returned a first token in
   0.9-2.1 s, and emitted a tool call in the tool-round probe.
2. There is no per-model first-token timeout; the outer abort is 60 s.
3. Before the model starts, the chat route performs a long sequential chain of
   database reads: domain, agent, rate limit, conversation, context, catalog,
   booking, AI config. Context is 20 messages, output is uncapped, and the tool
   loop allows 5 rounds.

## Implementation

### Phase 1 — realtime cursor and listener

- Add `cursor` to the SSE `done` events. The delta server returns the newest
  database `createdAt` it sent; if no messages were returned it echoes the
  request cursor. The chat POST returns the visitor message time, so an owner
  reply that arrives while the AI is streaming is not skipped. Never use the
  application server clock as a cursor.
- Hold the delta stream open for the full ~8 s after sending messages, and skip
  ids already sent in that stream. A client reconnect re-delivers one row, which
  the client deduplicates, instead of the server re-sending it every poll.
- Include the visitor message cursor on the AI error event, so a human can still
  answer after the model fails without a refresh.
- Add `id` to `HistoryMessage` / `OwnerReply`; deduplicate owner messages by id.
- Keep the widget cursor at the last message, not the done timestamp.
- Store owner handlers before the readiness check; start automatically when
  `conversationId` and `lastMessageAt` become available.
- Start the custom widget's owner listener after history for every status.
- Dashboard: update the cursor from messages and `done.cursor`; do not reconnect
  per message; reconnect after the poll closes. An empty conversation starts
  from the epoch, not the app server clock.
- Reduce the server delta poll from 1000 ms to 500 ms; reconnect 500 ms after
  the stream closes.
- Add `X-Accel-Buffering: no` to SSE responses.

### Phase 2 — model and timeout

- Default platform chat model: `gemini-3.5-flash-lite` (env `AI_MODEL` still
  overrides).
- Add a 12 s first-token timeout per model. If no chunk arrives, abort that
  attempt and try the fallback model. Keep the existing 60 s outer abort.
- Log when a fallback is used.

### Phase 3 — setup and response size

- Run context, catalog, booking config, and BYO AI resolution in parallel.
- Run agent lookup and the rate-limit check in parallel.
- Reduce `CONTEXT_WINDOW_MESSAGES` from 20 to 10.
- Add `max_tokens: 400` to chat completions.
- Reduce `MAX_TOOL_ROUNDS` from 5 to 3.

## Tests

- Unit: `buildDeltaStream` returns the last message timestamp as `cursor`, not
  the current time; does not resend the same id; delivers a new message without
  closing the stream.
- Typecheck: `@repo/widget-core`, `@repo/ai`, `@repo/api`, `web`.
- Widget build: `pnpm --filter web build:widget` (updates `public/widget.js`).
- Widget E2E: `pnpm --filter web test:widget` (owner reply without refresh).
- Browser: escalate a chat, owner replies, customer sees it without refresh.
- Browser: refresh an active chat after an owner reply, customer still streams it.
- Manual AI check: send 10 real questions, confirm first token and total time.

## Rollout / operations

- Set `AI_MODEL=gemini-3.5-flash-lite` in each deployed environment unless the
  code default is sufficient. Verify the model is available to the platform key.
- If many chats are open at once, raise the delta interval back to 1000 ms; the
  cursor fix still prevents lost messages.
- No new service, broker, or paid dependency.

## Risks

- `flash-lite` may be weaker at tool selection; test with real agent prompts and
  switch to `gemini-3.1-flash-lite` if needed.
- A 12 s first-token timeout can cut off a very slow but valid primary response;
  the fallback is expected to cover it.
- 500 ms polling increases database reads for concurrent open chats.
