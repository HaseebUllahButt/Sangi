# Sangi

A personal WhatsApp assistant with conversation history, tools, persistent browser sessions, voice notes, reminders, and file delivery.

## Run

Requires Linux with working unprivileged user namespaces, bubblewrap, Node.js 22.21+ or 24.5+, npm, and a native OpenCode executable. Setup verifies isolation, installs dependencies and Chromium, and creates the environment file. Install the operating system's Chromium libraries separately when needed.

```sh
npm run setup
# Fill in .env using .env.example.
npm start
```

Scan the QR code, or set `PAIR_PHONE_NUMBER` for a pairing code. `ALLOWED_NUMBERS` grants chat access; `ADMIN_NUMBER` controls administration. Unknown senders get invite onboarding.

`npm start` starts the WhatsApp controller. Each verified user gets a private engine on demand, with separate files, browser state, account caches and process/network namespaces. A group request gets a separate user-and-group sandbox. Engines cannot reach host services or other users; public web access goes through a restricted proxy. A machine without working isolation refuses tool work rather than using the host account.

Tool work is dispatched into a separate worker session. The chat stays available while it runs. Acceptance is confirmed before an acknowledgement; verified results return to the original conversation. Ask “still working?” or “stop” for immediate controls over your own work. On restart, unfinished jobs are reported as interrupted instead of replaying actions.

## Commands

| Command | Purpose |
| --- | --- |
| `npm start` | Start the managed service |
| `npm run check` | Check syntax, local imports, and all tests |
| `npm test` | Run the test suite |
| `npm run test:access` | Run access policy checks |
| `npm run brain` | Standalone host diagnostic only, not used by WhatsApp |
| `npm run start:bot` | Run the controller without its restart supervisor |
| `npm run sessions:compact` | Compact private tenant conversation histories |
| `npm run backup -- --dry-run` | Preview a document backup |

## Repository layout

| Location | Contents |
| --- | --- |
| `src/` | Application code; browser integration is in `src/browser/` |
| `scripts/` | Setup, startup, checks, maintenance, and PORTAL commands |
| `test/` | Automated tests, using temporary state |
| `docs/` | Architecture and deployment instructions |
| `.opencode/tools/` | OpenCode tool entrypoints |
| `.opencode/plugins/` | Foreground and worker execution gates |
| `AGENTS.md` | Assistant behavior and task instructions |
| `opencode.json` | Brain models and tool permissions |

Runtime data stays separate from source and is ignored by Git. Private engines live under `runtime/users/`; controller-only job journals live under `runtime/jobs/`. WhatsApp credentials and delivery retries remain outside every sandbox. Retired tools and old generation jobs are preserved under `runtime/archive/` and excluded from Docker builds.

The conversation supports short message bursts, quoted replies, private standing preferences, and immediate text status/stop controls during long work. See the [flow research](docs/agent-flow-research.md) for the product comparisons and next priorities.

See [architecture](docs/architecture.md), [operations](docs/operations.md), and [.env.example](.env.example) for configuration.
