# AGENTS.md

Guidance for coding agents working in this repository. Read it before the first change.

## What this is

A hosted service that connects a person's existing Nomi companion to a Chert line. The person texts the line over
iMessage and calls it on FaceTime Audio; every turn goes to the same Nomi main chat through the Nomi API. Nomi keeps the
personality, the conversation and the memory. The connector only carries words between Chert and Nomi.

## Commands

```sh
npm ci                 # Node 22.12 or newer
npm run typecheck      # tsc, no output on success
npm test               # vitest; the Postgres store tests start a throwaway cluster when Postgres 16 binaries exist
npm run build          # dist/
npm start              # needs CONNECTOR_SEAL_KEY; see .env.example
node scripts/preview-pages.ts 4317   # every setup and status page with sample data, light and dark, on 127.0.0.1
```

For page work, change `src/web/pages.ts`, look at every step in the preview at a laptop height (about 700 px) and at
phone width, in both themes, before committing. On a laptop or desktop the page itself must not scroll: the frame
takes the window's height and only the step column scrolls.

Set `NOMI_TEST_POSTGRES_BIN` to a folder with `initdb`, `postgres` and `pg_isready` when they are not on the usual paths.
Without them the Postgres store contract fails loudly rather than passing silently; install Postgres 16 or point the
variable at it.

## Layout

| Path | Role |
| --- | --- |
| `src/main.ts` | Process entry: configuration, logger, SIGTERM |
| `src/service.ts` | Wires the store, setup, message loops, line holders and web pages; the end-to-end test starts it |
| `src/config.ts` | Every environment setting, validated at start |
| `src/supervisor.ts` | One message loop per ready binding and per setup that can pair, one line holder per ready binding with calls |
| `src/core/messages.ts` | The iMessage loop: poll, journal, Nomi, reply |
| `src/core/calls.ts` | The line holder: relay connection, call decisions, call lifecycle |
| `src/core/setup.ts` | Setup steps, phone pairing and disconnect, without HTTP |
| `src/core/companion.ts` | One Nomi request at a time per binding; a call owns the companion while it lasts |
| `src/chert/control.ts` | Chert control plane client (sign-in, connectors, lines, calls, Shared messages) |
| `src/chert/relay.ts`, `src/chert/protocol.ts` | The connector relay WebSocket and its frames |
| `src/voice/session.ts`, `src/voice/turn.ts` | The speech session in the call's room; one caller turn to one Nomi message |
| `src/voice/tts.ts`, `src/voice/prepared.ts`, `src/voice/voices.ts` | Streaming speech, audio prepared ahead (greeting, cues, time warning), the voice for a Nomi's gender |
| `src/voice/room.ts`, `src/voice/speech.ts`, `src/voice/metrics.ts` | LiveKit rooms and tokens, the connector's spoken lines, call timings |
| `src/nomi/client.ts` | Nomi API client and error kinds |
| `src/store/` | `Store` interface, Postgres and in-memory implementations |
| `src/web/app.ts` | Routes: setup steps, status, avatar, assets, health, readiness and operator views |
| `src/web/pages.ts` | Server-rendered pages: one nonce'd stylesheet and script, no outside assets |
| `src/web/assets.ts`, `src/web/limit.ts` | The Chert logo served from this origin; the sign-in start rate limit |
| `src/seal.ts`, `src/log.ts` | Sealing at rest and redacted structured logs |
| `src/ops.ts` | Readiness check and the operator view's counts (numbers only, no identities beyond binding ids) |
| `scripts/smoke.ts` | Post-deploy smoke test: `node scripts/smoke.ts <base URL>`; set `OPERATOR_TOKEN` to include the operator check |
| `scripts/voice-smoke.ts` | Live call voice test on a LiveKit project with a stand-in reply; prints timings only |
| `scripts/preview-pages.ts` | Local gallery of every page with sample data, for design work |

## Invariants: do not break these

1. **A text reaches Nomi at most once.** The journal moves a text to `nomi_pending` before the request leaves. A text
   left there by a stopped process becomes `nomi_uncertain` and is never resent. Nomi's chat endpoint has no idempotency.
2. **A reply is sent with a key derived from the inbound text** (`nomi-reply-<binding>-<message>`). Retry a lost send
   with the same key, never a new one. Chert's `unknown` send state is not a failure to retry with a new key.
3. **One Nomi request at a time per binding**, through `Companion.run`, for texts and call turns alike.
4. **Only the paired owner phone is served.** Calls from any other caller are declined; texts from other phones are
   ignored. An inbound message never chooses the account or the Nomi.
5. **Greet only after Chert reports `bridge_ready`,** and within 10 seconds of it, or the line ends the call.
6. **Nothing sensitive in logs or responses**: no credential, phone number, message text, transcript or reply. Tests
   assert this. Use the field names in `src/log.ts`; add an identifier to its allow list only when it is a UUID.
7. **Disconnect blocks new work first** (state `disconnected`), then stops the line holder, revokes the connector
   binding, skips queued texts and removes the credentials.
8. **One replica.** A connector binding has one holder; a second process would fence the first. The hosting service
   runs one replica with no deploy overlap, set on the service itself (see README).
9. **A new sign-in to a paired binding proves the phone first.** It may see status and disconnect; changing a key or the
   Nomi needs a code texted from the paired phone (only a Chert API key that Chert stopped accepting may be replaced
   without one), and the paired phone is told about every change.
10. **Nothing runs unobserved.** Every promise that is not awaited (timers, event handlers) ends in a `.catch` that
    logs. An unhandled rejection would otherwise be logged only by the last-resort handler in `src/main.ts`, and an
    uncaught exception stops the process.
11. **A text loop keeps going when calls are refused.** A taken or unavailable line sets a reason on a ready binding
    and turns calls off; only a key problem pauses the binding.

## Conventions

- TypeScript strict mode, ESM, small functions, comments that say why.
- New behaviour comes with a test that fails before the change. Tests are deterministic and use no network: fake
  `fetch`, a fake relay on 127.0.0.1, fake rooms and voice runners.
- Commit messages are plain sentences in the imperative mood, one change per commit.
- Merge a pull request only when every check is green: the repository does not enforce it.
- This repository is public. Never commit credentials, filled `.env` files, customer data, phone numbers, internal
  hostnames, personal paths or tooling names. Configuration examples use empty values.
- Name no outside product or person as a source or inspiration. Nomi, Chert, LiveKit and OpenAI appear only as the
  services this code works with.
- No em dash or en dash characters in code or docs.

## External contracts

- Nomi API: https://api.nomi.ai/docs/ . `POST /v1/nomis/:id/chat` is synchronous, waits up to 30 seconds for a reply,
  and limits a message to 400 characters on a free plan and 800 with a subscription.
- Chert: https://docs.trychert.com . Shared and trial lines have no iMessage webhook: the connector reads
  `GET /api/v1/shared-messages` (the newest 50, no cursor) and sends with `POST /api/v1/shared-messages` and an
  `Idempotency-Key`. Calls arrive over the connector relay as for `chert dev`.
