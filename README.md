# Nomi Connector for Chert

Text your existing Nomi over iMessage, and call it on FaceTime Audio, on a Chert line.

**Status: live, pilot next.** The connector is built, tested (unit, Postgres, end-to-end against local fakes, and a live
voice test on LiveKit with a stand-in reply) and deployed. The first supervised run with a real Nomi account and phone
is the next step: text a detail, call and ask about it, then text again. Until then, treat it as a pilot.

Every text and every spoken turn goes to the same Nomi main chat through the Nomi API. Nomi keeps the personality, the
conversation and the memory; the connector only carries words between Chert and Nomi. Chert hosts the connector, the
Apple line, the media and the speech services, so a person needs no terminal, server, LiveKit account or speech key.

## Setup for a person

Open the connector's page and follow the steps:

1. **Sign in with Chert.** Approve the sign-in on Chert's own page. A new person creates a Chert account there; a
   project without a line gets a free trial line, and Chert verifies the phone by text.
2. **Add a Chert API key** for the project, so the connector can read and send the line's texts.
3. **Connect Nomi.** Paste the Nomi API key from the Nomi app: Profile, then Integrations.
4. **Choose your Nomi** from the list.
5. **Pair your phone.** Text the code shown on the page to the line from your phone.

The page then shows **Text your Nomi** and **Call your Nomi**, the connection state, limits and costs, and a
**Disconnect** control that stops all work and removes the stored keys. Conversations already saved in Nomi stay in
Nomi.

## How it works

| Channel | Path |
| --- | --- |
| iMessage | The owner's text on the Chert line, then the Nomi main chat, then Nomi's reply back through Chert |
| FaceTime Audio | The owner's speech, then speech to text, then the same Nomi main chat, then text to speech in the call |

- **Texts.** Shared and trial lines have no iMessage webhook, so the connector reads the line's newest messages every
  second while a conversation is going, every few seconds as it goes quiet and every ten seconds after an hour of
  quiet, and answers each new text from the paired phone, in order, one at a time. Every text is journaled, so a
  restart never sends a text to Nomi twice, and every reply is sent with an idempotency key, so it is never sent twice.
  A reply longer than one text goes as up to three texts split between sentences. The connector tells the person about
  each kind of trouble (Nomi busy, a daily limit, a text too long) at most once in 30 minutes.
- **Calls.** The connector holds the project's connector binding over Chert's relay, as `chert dev` does. It accepts a
  call only from the paired phone, opens a LiveKit room, and runs a speech session in it. It greets when Chert reports
  that FaceTime is ready, in a stock voice that suits the Nomi's gender and is clearly identified as the connector's
  voice, not Nomi's own voice. The greeting, the short "one moment" cues and a warning about 20 seconds before the
  call's time runs out are made ahead, so they play at once; replies play as their audio arrives.
- **Both together.** A call owns the companion while it lasts: texts sent during the call wait and are answered in order
  when it ends. Nomi refuses overlapping requests, so the connector never sends two at once.
- **Failures are told plainly.** A busy Nomi is retried after a pause; a revoked key, a daily limit, an over-long text or
  a lost answer from Nomi is reported to the person by a short text that starts with `Chert:`. A text whose fate at Nomi
  is unknown is never sent again.

## Scope

In: one Nomi per Chert project, one paired owner phone, incoming texts, owner-initiated FaceTime Audio calls.

Out: video, photos and files, group chats, messages or calls started by the Nomi, Nomi's own in-app voice.

## Limits and costs

Nomi's plan limits apply (daily messages; 400 characters per message on a free plan, 800 with a subscription). Chert's
plan limits apply independently: a free trial includes limited call minutes, and on a trial a line replies only within
24 hours of the phone's last text. Speech services are covered by the hosted connector.

## Run it

```sh
npm run setup    # checks Node 22.12+, installs, creates .env with a random seal key
npm run check    # typecheck, every test, build
npm run dev      # the service on http://localhost:8080
```

Configuration is described in `.env.example`. Without `DATABASE_URL` state is kept in memory, which is only for local
runs. Without the LiveKit and OpenAI settings the connector serves texts only.

Deployment is one container (`Dockerfile`) with Postgres. See [Operations](#operations) before the first deploy.

## Operations

**Link previews.** The home page publishes Open Graph and Twitter card metadata using `PUBLIC_ORIGIN`. Set it to the
public HTTPS origin used for sharing and sign-in. The bundled `assets/nomi-preview.png` supplies the preview image and
favicon; its URL includes a content digest so replacing the file changes the cache key. Preview text follows whether
voice is enabled and never includes a person's companion name or account details.

**One replica, no deploy overlap.** Run exactly one replica, and set the service so the old deployment stops before the
new one starts. A connector binding has one holder at a time: a second process would fence the first. Give the process
a short drain on stop; it closes its relay sockets first, so the next one takes the line at once.

**Health.** `GET /healthz` answers `200 {"ok":true}` while the process serves HTTP. It touches nothing else, so it is
the platform's health check.

**Readiness.** `GET /readyz` answers `200` when the store answers a trivial query within 2 seconds, and `503` when it
does not. The body is only `{"ok":...,"store":"ok"|"timeout"|"error"}`. One check runs at a time and its answer is
reused for a second, so frequent probes cost the store at most one query a second.

**Operator view.** Set `OPERATOR_TOKEN` (32 characters or more) and send it as `Authorization: Bearer <token>`.
Without it, or with any other value, the operator routes answer 404.

- `GET /operator/summary`: totals in short form. Bindings by state and attention reason; texts of the last 24 hours by
  final state (open, replied, uncertain, reply unknown, failed, expired, skipped); replies by Chert state (sent,
  pending, unknown); calls of the last 24 hours by state, with the median and max of each call metric (`turns`,
  `greeting_ms`, `first_audio_p50_ms`, `nomi_p50_ms` and the others); running message loops and line holders; uptime
  and the build commit.
- `GET /operator/bindings`: the same in full (failures and uncertain texts by outcome code, calls by end reason, Chert's
  reply states), plus each binding's id, state and reason.

Both carry counts and codes only: no phone number, no Nomi name, no words, no credential. The commit comes from
`RAILWAY_GIT_COMMIT_SHA`, else `BUILD_COMMIT`, when either holds a git commit id.

**Smoke test after a deploy.**

```sh
npm run smoke -- https://connector.example.com
OPERATOR_TOKEN=... npm run smoke -- https://connector.example.com   # also checks the operator route with it
```

It checks health and readiness, the home page's content security policy and security headers, that a cross-origin
POST to `/setup/start` is refused with 403, and that the operator routes answer 404 without the token. It prints PASS,
FAIL or SKIP for each check, never the token, and exits 1 when a check fails.

**Rotating the seal key.** The highest key version seals; every configured version opens. To rotate from version 1 to 2:

1. Make a key: `openssl rand -base64 32`.
2. Move the current key to `CONNECTOR_SEAL_KEY_V1`, set the new key as `CONNECTOR_SEAL_KEY` with
   `CONNECTOR_SEAL_KEY_VERSION=2`, and deploy. The new version must be the highest one configured.
3. New values are sealed with version 2. A stored credential sealed with version 1 still opens, and is sealed again with
   version 2 when it is next read. Ready bindings, setups in progress, status pages and live pairing codes keep working:
   the setup cookie, form tokens and pairing codes derive from the lowest version configured, which is still 1.
4. Remove `CONNECTOR_SEAL_KEY_V1` only when no stored value starts with `v1.` (`binding_secrets.sealed`, the
   `*_sealed` columns of `inbound_messages` and `setup_sessions`). A value whose key is gone does not open. Removing
   it moves the setup cookies to the next lowest version, which signs everyone out once.

**Session key.** To keep people signed in through every rotation, set `CONNECTOR_SESSION_KEY` (32 random bytes in
base64, `openssl rand -base64 32`). It then signs setup cookies, form tokens and pairing codes instead of a seal key.
Setting it, or changing it, signs everyone out once and ends live pairing codes; ready bindings keep working.

## Security

- Nomi keys, Chert credentials and the owner phone are sealed at rest with AES-256-GCM, each bound to its binding and
  field. Message text is kept sealed only until Nomi takes it, and a reply only until Chert takes it.
- Logs carry identifiers, states, timings and reason codes only: never a credential, a phone number or any words.
- The setup page uses a signed, HttpOnly cookie, checks the origin of every form post, and sends a strict content
  security policy.
- Signing in again to a paired Nomi shows its status and allows a disconnect. Changing a key or the Nomi first needs a
  code texted from the paired phone; only a Chert API key that Chert stopped accepting may be replaced without one. The
  paired phone gets a text for every such change and for a disconnect.
- Starting a sign-in is limited per client address (the first `X-Forwarded-For` address) and in total, and a setup
  that Chert never approved is closed after an hour.

## Development

See [AGENTS.md](AGENTS.md) for the layout, the commands, and the invariants the tests protect. `PLAN.md` is the
original integration plan, with the decisions taken during the build in its section 5a.

```sh
npm run preview -- 4317    # every page with sample data at http://127.0.0.1:4317/
npm run smoke -- <url>     # post-deploy checks against a running service
npm run voice-smoke        # a real call room on LiveKit with a stand-in reply; needs the LiveKit and OpenAI settings
```

Coding agents: [AGENTS.md](AGENTS.md) has the quickstart, recipes for common changes and the checklist before a pull
request.

## References

- [Nomi API](https://api.nomi.ai/docs/)
- [Chert documentation](https://docs.trychert.com)

## Call voice and clock handling

Choose Automatic, Coral, Ash or Alloy during Nomi selection or under **Manage > Call voice** on the status page.
Preview buttons play fixed OpenAI-generated samples; they never send a conversation or API key to the browser.
Automatic preserves the existing gender/default voice. A saved choice applies to the next call's greeting, cues
and replies; it never changes a call already in progress. A new browser sign-in must prove the paired phone before
changing the voice. These are connector voices, not Nomi's in-app voice.

Migration 6 adds a nullable voice choice with Automatic as the backwards-compatible default. Older binaries ignore
the new column, so rollback can leave it in place. No Mac installation or configuration change is required.

Call admission consumes Chert's server-issued remaining time using a monotonic clock, reserving 250 ms for relay
transit. Host wall-clock skew and clock jumps no longer shorten that preparation window. Resource-expiry timers and
LiveKit participant/service tokens use the same server-time anchor. Chert's database remains the final authority:
a delayed offer can cause a local preparation attempt, but cannot extend the server deadline or authorize a late
acceptance. Failed or cancelled preparation follows the existing room cleanup path. This protects call handling;
it does not change the host's system clock or external provider clocks.

The live voice smoke can exercise a chosen voice and simulated host skew with `VOICE_SMOKE_CHOICE=ash` and
`VOICE_SMOKE_HOST_SKEW_MS=86400000`. It uses real OpenAI and LiveKit services with synthetic words, not a Nomi chat.

## Visitor and setup analytics

The connector records visible-page JavaScript confirmations under a random, signed browser cookie
that lasts 30 days. A click or keypress records engagement separately. Known bot user agents,
Do Not Track, Global Privacy Control and the page's analytics opt-out are excluded. Browser IDs
are not people: automation, cookie resets and different devices can affect the counts.

Only fixed event names, random visitor IDs, daily counts and timestamps are stored. No API keys,
form contents, phone numbers, Nomi names, conversations, IP addresses, referrer URLs or user agents
are saved in analytics. Existing platform request logs are separate. The additive version 7
migration creates a new table; daily records are retained for 90 days and reports cover 30 UTC
calendar days. Existing data is not backfilled. Rolling back the application leaves the unused
analytics table in place and requires no Mac installation.

`GET /operator/analytics` uses the existing operator bearer token and returns aggregate counts
only. It includes browser visits, engagement, setup milestones, failed step submissions and
unfinished setups with no progress for 30 minutes. A completion requires a tracked setup start,
phone entry and ready status; returning-account sign-ins are excluded. Browser closure before
status confirmation, blocked tracking or dropped telemetry can undercount. Counts are capped and
explicitly marked partial if more than 50,000 daily event rows match the window. Telemetry writes
are bounded and serialized so analytics failures do not stop setup or occupy the whole database pool.

For a local dashboard, copy `scripts/analytics-dashboard.mjs` and `scripts/analytics-dashboard.html`
to a private local folder. Add `dashboard-config.json` containing `project`, `service`, `environment`
and `cwd` for the Railway service, plus optional `npx` executable path. Run the script with Node.
It opens a loopback-only dashboard with a Refresh button using the existing Railway CLI sign-in.
No operator token is copied into the local HTML or returned to the browser. Keep the launcher
running while using the dashboard. Refresh errors preserve the previous values and their timestamp.

### Optional PostHog session replay

Set `POSTHOG_PROJECT_TOKEN` to the public project token and `POSTHOG_HOST` to the project's
US or EU ingestion origin. Leave both empty to disable replay. Enable session replay in that
PostHog project. The pinned browser SDK and recorder are served by the connector; the CSP permits
connections only to the configured regional ingestion and configuration hosts, with no remote scripts.

Recordings show setup interactions, with `nomi_setup_step`, `nomi_setup_click`,
`nomi_setup_submit` and `nomi_setup_result` events tagged `app=nomi-connector`.
Filter recordings to the connector's configured public URL to separate them from other sites.
There is no server SDK or account identification: browser IDs stay separate from account records.

Inputs and page text are masked before transmission, except explicitly marked static headings and
buttons. DOM attributes are allowlisted; links, values, metadata, nonces, companion images and Nomi
choices are hidden. Console logs, network bodies and headers, canvas, exception capture and generic
autocapture are disabled. Event properties are allowlisted and page URLs contain no query or fragment.
The recorder respects the existing opt-out, Do Not Track and Global Privacy Control, and the setup
page discloses recordings with an opt-out link. Existing PostHog project settings and retention are
unchanged. The separate Chert sign-in window is not recorded by this integration.

Replays begin only after deployment and SDK load; blockers or privacy settings can exclude sessions.
They show observable behavior, not a person's reason for leaving. No historical sessions are backfilled.
Disabling both environment variables and redeploying stops new recordings. No database migration,
Chert platform update or per-Mac worker installation is required.

### Signup without a Chert API key

Set `CHERT_SIMPLE_SIGNUP=1` only after deploying Chert's Nomi authorization endpoints,
with the same confidential `CHERT_NOMI_CLIENT_SECRET` on both services. `CHERT_ORIGIN`
must match Chert's configured Nomi approval origin. Users sign in or create an account,
verify their phone once, then provide their Nomi API key and choose a companion and voice.
No paid plan is started automatically; existing trial eligibility and capacity limits apply.

Existing API-key connections keep working. New authorizations use sealed, automatically
renewed credentials restricted to the verified phone and line. Revoked authorizations never
fall back to an old API key. Reconnecting an existing Nomi requires the same verified phone.
Disconnect stops work immediately; a failed remote revocation retains only the stored state
needed to retry on the cleanup sweep. The grant is removed after Chert confirms revocation.

Rollback: switch off new entry with `CHERT_SIMPLE_SIGNUP=0`, but retain a connector release
that understands both credential modes and keep the Chert renewal/request endpoints live.
Do not roll back to an older binary after users have created renewable authorizations.

### Shared-line typing and standard reactions

The connector checks the assigned line's messaging capabilities before starting typing for an active text answer.
Qualified free/trial and shared lines use the same project key or managed Nomi authorization as ordinary texting.
No additional key, chat ID or signup step is needed. Texts queued behind a call do not start typing.

Typing refreshes only while the answer is active, at most once every five seconds and for at most 35 seconds.
Each capability/typing attempt is bounded to ten seconds. Reply submission, errors, disconnect and graceful shutdown
end local refreshes and attempt a final stop after any pending request. Disconnect and graceful shutdown wait at most
20 seconds for the pending request plus final stop; call shutdown starts immediately. Typing failures never retry a
Nomi turn or hold up a text reply.
The client sends a per-answer typing ID and increasing sequence so Chert can reject stale updates after a stop.
A timed-out start may still be applied remotely after a stop; the client cannot undo a provider request whose answer
was lost. A process crash cannot send a final stop. The line's provider expiry behavior must be physically qualified before
Chert advertises typing support. Successful HTTP acceptance does not prove that the recipient saw dots.

`ChertControl.reactToSharedMessage` exposes explicit add/remove for love, like, dislike, laugh, emphasize and question,
including message-part targeting and a required idempotency key. It uses the same authorization as typing. Nomi does
not choose or send reactions automatically. Incoming reactions are not forwarded into Nomi's conversation.

Release dependency: deploy the matching Chert shared-action APIs, Nomi gateway permissions and provider support,
then qualify and enable the intended lines before releasing this connector. The Chert capability response is the
operational switch; unsupported or disabled lines keep their current text and call behavior. This source change
is not deployed and does not establish physical typing or reaction acceptance. No Nomi database migration or Mac
worker installation is introduced by this connector change; line-specific provider prerequisites belong to the
matching Chert release.
