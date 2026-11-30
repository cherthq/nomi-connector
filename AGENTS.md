# AGENTS.md

The guide for any coding agent working in this repository (CLAUDE.md points here). Read it before the first change.

## What this is

A hosted service that connects a person's existing Nomi companion to a Chert line. The person texts the line over
iMessage and calls it on FaceTime Audio; every turn goes to the same Nomi main chat through the Nomi API. Nomi keeps the
personality, the conversation and the memory. The connector only carries words between Chert and Nomi.

## Quickstart

```sh
npm run setup    # checks Node 22.12+, installs, creates .env with a random seal key, says what is missing
npm run check    # typecheck, every test, build: run it before every commit
npm run dev      # the service on http://localhost:8080, state in memory, no accounts needed
```

No account or key is needed to build, test or run it locally. Optional extras:

- **Postgres 16 binaries** for the store tests (`brew install postgresql@16`, or `apt install postgresql-16`, or set
  `NOMI_TEST_POSTGRES_BIN` to the folder with `initdb`, `postgres` and `pg_isready`). Without them those tests fail
  loudly rather than pass silently. `npm run setup` tells you whether they were found.
- **LiveKit and OpenAI settings** in `.env` turn on FaceTime Audio and the live voice test. Without them the service
  serves texts only, and every unit and end-to-end test still runs.

## Commands

| Command | What it does |
| --- | --- |
| `npm run setup` | Node check, install, `.env` with a random seal key (an existing `.env` is never changed) |
| `npm run check` | Typecheck, all tests, build. Must pass before a pull request |
| `npm run dev` | Build and run with `.env` on port 8080 |
| `npm run preview -- 4317` | Every setup and status page with sample data at http://127.0.0.1:4317/ |
| `npm test` | Tests only (`npx vitest run tests/<file>.test.ts` for one file) |
| `npm run smoke -- <url>` | Post-deploy checks against a running service; set `OPERATOR_TOKEN` to include the operator view |
| `npm run voice-smoke` | A real call room on LiveKit with a stand-in reply (needs the LiveKit and OpenAI settings); prints timings only |

## Recipes

| Task | Change | Then verify |
| --- | --- | --- |
| A page or its look | `src/web/pages.ts` | `npm run preview -- 4317`: every step at a laptop height (about 700 px) and at phone width, light and dark. On a laptop the page itself must not scroll; only the step column may. `tests/web.test.ts` |
| How texts are handled | `src/core/messages.ts` | `tests/messages.test.ts`, `tests/e2e.test.ts` |
| How calls are handled | `src/core/calls.ts`, `src/voice/*` | `tests/calls.test.ts`, the voice tests, then `npm run voice-smoke` when keys are at hand |
| A setup step | `src/core/setup.ts`, `src/web/app.ts`, `src/web/pages.ts` | `tests/setup.test.ts`, `tests/web.test.ts`, `tests/e2e.test.ts` |
| A new setting | `src/config.ts` | Add it to `.env.example` with one line on what it does, and to README if people set it |
| Stored data | A new migration version in `src/store/postgres.ts` (additive only), the same in `src/store/memory.ts` | The contract in `tests/store.test.ts` runs on both stores |
| A Chert or Nomi call | `src/chert/control.ts`, `src/nomi/client.ts` | Tests with a fake `fetch`; read the contracts below first |
| Deploy | Nothing in code | README, Operations: one replica, no deploy overlap, then `npm run smoke -- <url>` |

## Before a pull request

1. `npm run check` passes.
2. New behaviour has a test that failed before the change.
3. No credential, phone number, message text or private name in code, tests, docs or commit messages.
4. No em dash or en dash characters (`git grep -P "\x{2014}|\x{2013}"` finds none).
5. The description has three headings, What, Why and How, each with bullets; How ends with `Release:` and `Tests:`.
6. Merge only when every check is green: the repository does not enforce it.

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
| `scripts/setup.mjs` | `npm run setup`: Node check, install, `.env` with a random seal key |
| `scripts/smoke.ts` | `npm run smoke -- <url>`: post-deploy checks; set `OPERATOR_TOKEN` to include the operator view |
| `scripts/voice-smoke.ts` | `npm run voice-smoke`: live call voice test on LiveKit with a stand-in reply; prints timings only |
| `scripts/preview-pages.ts` | `npm run preview -- <port>`: every page with sample data, for design work |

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
