# Sangi

Send a WhatsApp message, voice note or file to a [Helm](https://github.com/HaseebUllahButt/Helm) chat.
Open the same chat in Helm to follow the work. The agent can run commands and change files on your machines.

```mermaid
flowchart LR
  A[WhatsApp] <--> B[Sangi]
  B <--> C[Helm chat]
  C <--> D[Your computers]
```

## Try it on WhatsApp

> Every weekday at 9 am, remind me to review my open pull requests.

Ask Sangi to list your reminders, pause one or cancel it.
Send `status` for a progress report or `stop` to interrupt a task.

## Set up

Use Node.js 22 or later on the machine that runs Helm. Run `helm agents` to find your account name.

```sh
npm install
cp .env.example .env
```

Set `OWNER_NUMBER` to your full international phone number and `HELM_ACCOUNT` to the account name in `.env`.
Run `npm start`. Open **Linked Devices** in WhatsApp and scan the QR code.
For a pairing code, set `PAIR_PHONE_NUMBER` before you start.

## Controls

| You send | What happens |
| --- | --- |
| Any message, voice note, picture or file | The Helm chat receives it and replies |
| `status` or "still working?" | Says what it is doing, at once |
| `stop` or `bas karo` | Stops the current work |
| `!new` | Starts a new Helm chat |
| `!approval on` / `!approval off` | Ask before it messages anyone for you (on by default) |
| `yes` / `no` | Answers the open question: a Helm approval, or a message waiting to go out |

## Who can do what

Only the owner gets answers by default. Guests use separate chats without access to the owner's Helm machines.
Sangi runs with the host account's permissions. Protect its login files in `creds/` and its local notes in `assistant/MEMORY.md`.

Sangi asks before sending messages to other people by default. Reply `yes #ID` or `no #ID` to choose a request.
A plain yes or no works when only one question is open.

Sangi allows up to 10 messages per request, 30 per hour and 15 per hour to one person.
If a recipient replies “stop”, Sangi cancels the rest and tells you.

<details>
<summary>Approvals, retries and restarts</summary>

- Only the owner can approve sends or change guest permissions through WhatsApp. Upgrades from older releases turn approvals back on.
- A changed file needs new approval. Sangi keeps a copy of the approved bytes and reuses the same message ID for retries.
- Sangi counts a send before delivery. Uncertain deliveries count toward the limit. WhatsApp can still deliver duplicates.
- Queued requests survive restarts. Sangi reports interrupted work so you can inspect the chat before repeating an action.
- Other processes with access to the same local files can change Sangi's state.

</details>

<details>
<summary>Code map and tests</summary>

`npm run check` checks the code and runs the tests. The tests use a fake Helm and a fake WhatsApp.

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

</details>
