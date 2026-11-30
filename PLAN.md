# Nomi Connector Integration Plan

Date: November 30, 2026

Status: implemented (see README.md). Deterministic tests, an end-to-end test against local fakes, and a live voice test on LiveKit pass. The supervised pilot with an owner's Nomi account and phone (section 4) is the open launch gate.

## 1. Outcome and product boundary

Let a person text and call their existing Nomi through Chert with a three-step setup: connect their account, select a companion, and verify their phone. Chert hosts the integration and speech services. Users bring only their Nomi credentials and a phone that can complete Chert's iMessage verification and use FaceTime.

Both channels send to the selected Nomi's main chat. We do not substitute a different conversational model or promise identical native voice, perfect recall, or live video. The first release supports one companion and one verified owner per project, incoming text messages, and owner-initiated FaceTime Audio calls.

## 2. Proposed components

| Component | Responsibility |
| --- | --- |
| Chert console setup | Authenticate the user, collect the Nomi key securely, select a companion, verify the phone, and expose status/disconnect |
| Nomi client | Validate access, list Nomis, fetch the selected avatar, send messages, and classify errors |
| Hosted connector | Maintain project/phone/Nomi bindings, ordered work, delivery records, and channel coordination |
| iMessage adapter | Receive authorized inbound events and send the corresponding Nomi reply through Chert |
| FaceTime adapter | Join Chert's call-scoped LiveKit room and handle transcription, speech playback, interruptions, and teardown |

Proposed implementation: TypeScript for the Nomi client and connector, using Chert's supported SDK/API and a compatible LiveKit voice runtime. Choose the speech providers after a latency and cost comparison. Reuse existing Chert infrastructure rather than changing the Mac worker.

This repository owns connector code and its tests. Any required Chert console, control-plane, or hosted-runtime changes belong in their respective repositories and need separate tracked changes. Existing generic hosted-agent setup must not be assumed to accept a Nomi backend without implementation work.

## 3. Implementation stages

### Stage A — Account connection and ownership

- Add a secure Nomi-key form with a direct link to the provider's key instructions; never request keys through chat or iMessage.
- Validate the key with `GET /v1/nomis`, then populate a name/avatar picker and verify the chosen Nomi belongs to that account.
- Bind the selected Nomi to an authenticated Chert project and verified owner phone. Reject other senders; never let an incoming message choose the account or Nomi.
- Encrypt the credential at rest, restrict decryption to the connector, and exclude keys and private chat bodies from routine logs.
- Provide actionable states such as connecting, ready, invalid credentials, quota exhausted, and disconnected. Show costs and limits before activation.

**Exit:** the correct user can select their Nomi, unauthorized users cannot access the binding, and credentials can be removed safely.

### Stage B — iMessage first

- Receive inbound messages through the supported Chert interface for the assigned plan/line; verify authentication and project ownership.
- Deduplicate using stable inbound message IDs and persist processing state before contacting Nomi.
- Send the text to `POST /v1/nomis/:id/chat`, then deliver its returned reply through Chert with a stable send idempotency key.
- Serialize requests per bound companion. Handle Nomi's busy state, message-length limits, daily quotas, and rate limits without losing queued messages.
- If Nomi may have accepted a request but its response was lost, mark it uncertain instead of blindly resending. The documented chat API does not establish an idempotent replay mechanism.
- Distinguish accepted, submitted, delivered where supported, failed, and uncertain states. Do not claim delivery from an acceptance receipt.

**Exit:** one text produces one Nomi exchange and one corresponding reply, including duplicate-event and restart tests.

### Stage C — FaceTime Audio

- Connect the verified owner's incoming call through Chert's existing call-scoped LiveKit flow. Reuse normal line admission and readiness checks.
- Transcribe completed speech turns, send them to the same Nomi main chat, synthesize the response, and publish audio back into the call.
- Start with one labeled connector voice. Confirm the chosen Nomi account is eligible for API chat; this does not export Nomi's native calling feature.
- Wait for Chert's bridge-ready signal before greeting. A room join alone is not proof the caller can hear audio.
- Support interruption by stopping queued speech promptly. A stopped playback does not undo the Nomi chat turn; retain that distinction in connector state.
- Queue iMessages while a call owns the companion, drain them in order afterward, and bound queue age/size. Handle requests made concurrently in Nomi's own app as a provider busy condition.
- End speech tasks and release call resources on hangup, disconnect, or failure. Prevent late responses from reaching a later call.

**Exit:** a supervised call supports two-way conversation, interruption, and clean hangup; the next call can use the line normally.

### Stage D — Setup and pilot

- Present the three-step flow from the README, hiding infrastructure setup from users.
- Start hosted service resources only after account connection, ownership checks, and required plan availability are established.
- Show a number and text/call actions only after the corresponding channel is ready. Report unavailable capacity honestly.
- Disconnect blocks new work immediately, cancels queued work, ends active media safely, and removes stored credentials. It does not delete conversations already saved in Nomi.
- Pilot with one owner account, then a small opt-in group after resolving observed failures.

## 4. Validation and launch gates

Deterministic tests cover unauthorized senders, cross-project access, credential removal, duplicate inbound events, concurrent requests, Nomi quotas/busy errors, ambiguous timeouts, send failures, process restarts, and stale call callbacks. Use synthetic data in these tests.

With an owner-authorized account and supervised call, verify:

1. A harmless detail sent by iMessage appears in the selected Nomi's main chat.
2. A FaceTime Audio conversation can refer to that detail; a later text can continue the conversation. Record actual recall rather than assuming it.
3. Measure end-of-speech to first audible response, transcription quality, interruption response, and total call cost. Agree acceptable thresholds before wider rollout.
4. Hangup stops media and leaves the line reusable; queued texts resume without duplicate Nomi turns.
5. Revoked keys, exhausted quotas, unavailable lines, and disconnect produce clear user-visible outcomes.

Record a short demo only after these checks pass. Keep response delays representative. Documentation or mock tests alone do not establish a working integration.

## 5. Decisions to resolve before implementation

- Which current Chert messaging interface and hosted-agent lifecycle should this connector use on trial/shared lines? Confirm source contracts and deployment availability.
- Which speech providers meet the pilot's latency, voice quality, and cost targets, and who covers usage?
- What queue limits, timeout behavior, and retention periods are appropriate? Prefer minimal connector content retention; Nomi remains the conversation store.
- Does Nomi's current API/account policy support the expected hosted usage and request volume? Confirm any partnership requirements before public launch.
- What implementation changes are needed in the Chert console and hosting layer to make this a three-step product rather than a developer setup?

## 5a. Decisions taken in the implementation

- **Messaging interface.** Trial and Shared lines have no iMessage webhook. The connector reads `GET /api/v1/shared-messages` every second during a conversation and up to every ten seconds when quiet, and replies with `POST /api/v1/shared-messages` and an idempotency key, using a project API key.
- **Call lifecycle.** The connector holds the project's connector binding over the relay, as `chert dev` does, with the credential from Chert's browser sign-in. It creates each call's LiveKit room itself and greets on the line's `bridge_ready`.
- **Speech.** OpenAI transcription (`gpt-4o-mini-transcribe`) and speech (`gpt-4o-mini-tts`), with on-device voice activity detection. Measured with an instant stand-in reply: about 3 seconds from the end of the caller's speech to audible audio. About 1.5 seconds of that is a deliberate wait, so a sentence split by a pause is not sent to Nomi as two messages.
- **Queue and retention.** One Nomi request at a time per companion. A busy Nomi is retried with back-off, up to 12 times. A text still waiting after 30 minutes is not sent. Message and reply bodies are kept sealed only until Nomi or Chert takes them.
- **Console and hosting.** No control-plane, console or Mac change. One extra setup step remains: a Chert API key, because the browser sign-in credential may not use the Shared message routes. Allowing those two routes for that credential in the control plane would remove the step.
- **Still open.** Nomi's policy for hosted use at volume, and who covers speech costs at scale.

## 6. Deployment scope

This plan authorizes no installation, deployment, account connection, or call by itself. The expected implementation is cloud-only and reuses installed Chert workers. If implementation reveals a required worker binary, asset, configuration, or restart change, track it in Chert's installation log before rollout. This documentation-only commit requires no per-Mac installation.

## References

- [Nomi authentication and companion selection](https://api.nomi.ai/docs/)
- [Nomi main-chat endpoint and errors](https://api.nomi.ai/docs/reference/post-v1-nomis-id-chat/)
- [Nomi rate limits](https://api.nomi.ai/docs/reference/general/)
- [Nomi API reference](https://api.nomi.ai/docs/category/api-reference/)
- [Chert personal-agent operations](https://docs.trychert.com/facetime-cli/personal-agent)
- [Chert FaceTime bring-your-own-room integration](https://docs.trychert.com/facetime/bring-your-own-room)
