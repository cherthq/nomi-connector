# Nomi Connector for Chert

Text your existing Nomi over iMessage, then continue the conversation on FaceTime Audio.

**Status: planning only.** No connector, hosted setup, or live Nomi integration has been implemented or validated yet.

## Goal

Connect a user's existing Nomi companion to Chert's Apple calling and messaging infrastructure. Both channels use the same Nomi main-chat API, keeping Nomi responsible for its personality, conversation, and memory instead of recreating the companion with another model. Cross-channel recall must be verified in the pilot; perfect memory is not promised.

Chert will host the connector and handle the Apple line, media transport, and speech services. Users should not need a terminal, a LiveKit account, a server, or separate speech-provider keys.

## Proposed setup

1. **Connect Nomi.** Sign in to Chert and enter a Nomi API key in a secure settings form. Link directly to instructions for finding it under Nomi's Profile → Integrations.
2. **Choose a companion.** Fetch the account's Nomis and display a name/avatar picker.
3. **Verify a phone.** Complete Chert's iMessage verification. Once the connector is ready, show the assigned number with **Text your Nomi** and **Call your Nomi** actions.

Display applicable trial limits and costs before activation. Provide connection status and a disconnect/delete-credentials control. The target is a simple setup flow, not a claim that these screens already exist.

## How it will work

| Channel | Proposed flow |
| --- | --- |
| iMessage | Incoming Chert text → existing Nomi's main chat → reply through Chert |
| FaceTime Audio | Caller speech → transcription → the same Nomi chat → synthesized speech through Chert |

The initial voice will be clearly identified as a connector voice. Nomi's public API does not document a native live voice stream; matching the companion's in-app voice is outside the initial scope.

## Initial scope

- One Nomi per Chert project and one verified owner phone.
- Incoming text iMessages and owner-initiated FaceTime Audio calls.
- Ordered requests across both channels, with texts queued during calls.
- Secure credential storage, visible error states, and safe disconnect.
- No animated video, photo understanding, group conversations, proactive messages, or agent-initiated calls.

## Delivery summary

1. Build the shared Nomi connection and secure account binding.
2. Launch the iMessage reply loop first.
3. Add FaceTime Audio using Chert's existing LiveKit bridge.
4. Validate continuity, delays, interruptions, recovery, and cleanup.
5. Package the three-step setup and invite a small pilot group.

**Acceptance demo:** text Nomi a harmless detail, call and ask about it, then text a follow-up. Confirm the exchanges reach the intended Nomi's main chat and that the line is reusable after hangup.

See [PLAN.md](PLAN.md) for implementation stages, acceptance criteria, and open decisions.

## Cost and availability

Nomi account quotas, Chert plan limits, and speech/hosting usage apply independently. A free Chert trial does not make the complete integration free indefinitely. Final pricing and platform availability must be checked before launch.

## References

- [Nomi API getting started](https://api.nomi.ai/docs/)
- [Nomi main-chat endpoint](https://api.nomi.ai/docs/reference/post-v1-nomis-id-chat/)
- [Nomi integration partnerships](https://nomi.ai/nomi-ai-companion-api-partnerships/)
- [Chert FaceTime documentation](https://docs.trychert.com/facetime/introduction)

Plan recorded November 30, 2026. This repository currently contains documentation only.
