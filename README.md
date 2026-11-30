# Nomi Connector for Chert

Text your existing Nomi over iMessage, and call it on FaceTime Audio, on a Chert line.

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
  that FaceTime is ready, in a voice clearly identified as the connector's voice, not Nomi's own voice.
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
cp .env.example .env      # fill CONNECTOR_SEAL_KEY at least
npm ci
npm test
npm run build && node --env-file=.env dist/src/main.js
```

Configuration is described in `.env.example`. Without `DATABASE_URL` state is kept in memory, which is only for local
runs. Without the LiveKit and OpenAI settings the connector serves texts only.

Deployment is one container (`Dockerfile`) with Postgres. Run exactly one replica with no deploy overlap, a health
check on `/healthz`, and a short drain on stop: a connector binding has one holder at a time, and a stopping process
closes its relay sockets first so the next one takes the line at once.

## Security

- Nomi keys, Chert credentials and the owner phone are sealed at rest with AES-256-GCM, each bound to its binding and
  field. Message text is kept sealed only until Nomi takes it, and a reply only until Chert takes it.
- Logs carry identifiers, states, timings and reason codes only: never a credential, a phone number or any words.
- The setup page uses a signed, HttpOnly cookie, checks the origin of every form post, and sends a strict content
  security policy.

## Development

See [AGENTS.md](AGENTS.md) for the layout, the commands, and the invariants the tests protect.

## References

- [Nomi API](https://api.nomi.ai/docs/)
- [Chert documentation](https://docs.trychert.com)
