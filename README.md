# Sangi

Your personal assistant on WhatsApp, powered by Helm.

You text Sangi. Sangi passes the message to one long-lived Helm chat (the "brain") and sends its answer back to WhatsApp. The brain is a real coding agent in your Helm network, so it can work on any of your machines, run commands, read and write files, browse, and start helpers. You can also open the same chat in the Helm app.

By default only the configured owner receives answers. Optional guests have separate chats without access to the owner's Helm machines.

## What you can do

| You send | What happens |
| --- | --- |
| Any message, voice note, picture or file | The brain gets it and answers |
| `status` or "still working?" | Says what it is doing, at once |
| `stop` or `bas karo` | Stops the current work |
| `!new` | Starts a fresh brain chat |
| `!approval on` / `!approval off` | Ask before it messages anyone for you (on by default) |
| `yes` / `no` | Answers the open question: a Helm approval, or a message waiting to go out |

The brain can also:
- set reminders and repeating jobs ("every morning at 9 check X and tell me"), and list, pause or cancel them;
- send you files and pictures;
- message other people for you. It shows you the message first and waits for your yes. Hard limits always apply: 10 messages per request, 30 per hour, 15 per hour to one person. If that person says "stop", the rest is dropped and you are told.

### Reliability and trust boundaries

- The owner is matched by their full configured international phone number. The local bridge can request outgoing sends, but it cannot grant its own approvals or change guest permissions. Only owner WhatsApp controls can do that. On upgrade from older releases, send approval is re-enabled until the owner explicitly changes it.
- Reply yes #ID or no #ID to a specific outgoing approval. A plain yes/no is accepted only when exactly one question is open. Each file approval is tied to the file's bytes; if it changes before delivery, a new approval is required.
- The rolling send quota is reserved before network I/O and persisted; uncertain delivery is counted conservatively. Media retries keep the same message ID and a local snapshot of the exact bytes, not a mutable source path. WhatsApp remains the external delivery system; this does not guarantee exactly-once delivery.
- Queued owner turns survive a process restart. A running turn is not replayed automatically because it may have taken external action; Sangi reports the interruption so you can inspect Helm.
- Sangi and Helm run with the permissions of their host account. This is not a sandbox or a security boundary against an arbitrary process that can change local state.

It keeps lasting notes about you in `assistant/MEMORY.md` (not in git).

## Run it

On the machine that runs Helm (normally the VM):

```sh
npm install
cp .env.example .env     # set OWNER_NUMBER and HELM_ACCOUNT
npm start
```

Scan the QR code (WhatsApp > Linked Devices), or set `PAIR_PHONE_NUMBER` to get a code. `helm agents` lists the accounts you can use for `HELM_ACCOUNT`.

`npm run check` checks the code and runs the tests. The tests use a fake Helm and a fake WhatsApp.

## How it is built

```mermaid
flowchart LR
  WA[Your WhatsApp] --> wa[src/wa: connect, read, send]
  wa --> chat[src/chat.js: owner only, commands, queue]
  chat --> brain[src/brain.js]
  brain --> helm[src/helm.js: Helm's own client]
  helm --> agent[Helm chat on the VM]
  agent -- runs --> cli[scripts/sangi.js]
  cli --> bridge[src/bridge.js] --> tools[src/tools.js: files, reminders, sending]
```

| Place | What it holds |
| --- | --- |
| `src/wa/` | WhatsApp: connection, pairing, contacts, reading messages, sending, media, voice notes |
| `src/chat.js` | What happens to each message |
| `src/inbox.js` | Joins quick messages into one; status and stop |
| `src/brain.js`, `src/helm.js` | The Helm chat: start it, send to it, read the answer, answer its questions |
| `scripts/sangi.js` | The command the brain runs to reach WhatsApp |
| `src/bridge.js`, `src/tools.js` | What that command can do |
| `src/routines.js`, `src/time.js` | Reminders and repeating jobs |
| `src/outgoing.js` | Messages to other people: approval, limits, stop |
| `assistant/AGENTS.md` | The brain's voice and rules |
| `data/` | What the bot saves (not in git) |
| `creds/` | WhatsApp login (not in git) |
