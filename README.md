# Sangi

Your personal assistant on WhatsApp, powered by Helm.

Sangi reads your WhatsApp messages while other tasks run. A dispatcher groups related messages and gives each separate order to its own agent. A correction goes to the same agent, even during work. If the connection between messages is unclear, Sangi asks and keeps those messages for your answer.

For example, send a picture, a course notice and "make me a quiz sheet". Then ask about train times. You can get the train times while the quiz sheet is still in progress.

The dispatcher and agents use the same Helm account. The defaults are Terra 6.1 and high reasoning. Guests have separate chats without access to the owner's agents.

Sangi reacts once per group of related messages. 👀 means work started, ✅ means Sangi replied, ❓ means it needs an answer and ⚠️ means the task failed. Check the reply for the actual result. A 👍 on a correction means it joined the current task. Sangi can also react to casual messages.

## What you can do

| You send | What happens |
| --- | --- |
| Any message, voice note, picture or file | Sangi groups it with related messages and replies to the order |
| `status` or "still working?" | Lists running tasks and their numbers |
| `stop` or `bas karo` | Stops all agent tasks and clears waiting messages |
| `stop #3` | Stops only task 3 |
| `!new` | Stops the agents and starts a fresh conversation |
| `!approval on` / `!approval off` | Ask before it messages anyone for you (on by default) |
| `yes` / `no` | Answers one open question. Use `yes #3` or `no #3` if several are open |

Sangi can also
- set reminders and repeating jobs ("every morning at 9 check X and tell me"), and list, pause or cancel them;
- send you files and pictures;
- message other people for you. With approvals on, it shows you the message and waits for your yes. Hard limits always apply: 10 messages per request, 30 per hour, 15 per hour to one person. If that person says "stop", the rest is dropped and you are told.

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
  wa --> chat[src/chat.js: intake and controls]
  chat --> dispatch[src/dispatch.js: group messages]
  dispatch --> jobs[src/jobs.js: independent tasks]
  jobs --> brain[src/brain.js]
  brain --> helm[src/helm.js: Helm's own client]
  helm --> agent[Helm agents on the VM]
  agent -- runs --> cli[scripts/sangi.js]
  cli --> bridge[src/bridge.js] --> tools[src/tools.js: files, reminders, sending]
```

| Place | What it holds |
| --- | --- |
| `src/wa/` | WhatsApp: connection, pairing, contacts, reading messages, sending, media, voice notes |
| `src/chat.js` | What happens to each message |
| `src/inbox.js`, `src/dispatch.js` | Collects quick messages and checks the dispatcher assigned each one once |
| `src/jobs.js` | Starts agents, passes on corrections and tracks active work |
| `src/brain.js`, `src/helm.js` | The Helm chat: start it, send to it, read the answer, answer its questions |
| `scripts/sangi.js` | The command the brain runs to reach WhatsApp |
| `src/bridge.js`, `src/tools.js` | What that command can do |
| `src/routines.js`, `src/time.js` | Reminders and repeating jobs |
| `src/outgoing.js` | Messages to other people: approval, limits, stop |
| `assistant/AGENTS.md` | The brain's voice and rules |
| `data/` | What the bot saves (not in git) |
| `creds/` | WhatsApp login (not in git) |
