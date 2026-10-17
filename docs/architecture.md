# Architecture

All application code lives in `src/`. `src/index.js` loads state and connects the modules; `scripts/start.js` launches the service.

## Message flow

```text
connection -> handler -> access policy -> fragment collection and per-chat queue
                      -> commands and reminders
                      -> message parts and user context
                      -> private foreground session -> background dispatch
                      -> private worker session -> sandboxed tools
                      -> delivery -> durable media outbox
```

Compatible fragments combine into one foreground conversation turn. That turn resolves references, then dispatches tool work with the `background` tool. A controller binding supplies the authenticated requester, role, original message, attachments and destination; the model cannot choose another user. Workers have separate persistent sessions, so ordinary chat continues while they run. A before-tool hook allows only dispatch in the foreground and blocks recursive dispatch/native subagents in workers. The provider retains its normal declared tool harness.

The dispatch acknowledgement precedes even a very fast worker's completion. Status and stop bypass the conversation queue. Stop cancels this requester's foreground and queued/running jobs in this conversation, suppressing late cancelled output. It does not undo an external action. Up to two jobs run per requester, with eight pending jobs allowed; another requester's work has independent slots.

| Responsibility | Modules |
| --- | --- |
| Connection and WhatsApp identity | `connection`, `identity`, `contacts`, `jid`, `pairing` |
| Access and administration | `access`, `invite`, `groups`, `ratelimit`, `commands`, `command-spec` |
| Conversation and model requests | `handler`, `inbox`, `parts`, `conversation`, `brain`, `model-policy` |
| Memory | `behavior`, `knowledge`, `notes`, `session-key`, `alias`, `store` |
| Delivery | `deliver`, `reply`, `messaging`, `media`, `mime`, `sent`, `outbox` |
| Scheduled tasks | `reminders`, `scheduler` |
| Browser and PORTAL | `browser/`, `portal`, PORTAL scripts |
| Voice transcription | `whisper` |
| Process lifecycle | `service`, application entrypoint |
| Private execution and network | `isolation/`, OpenCode execution plugin |
| Background lifecycle | `jobs`, `work`, private dispatch broker |

## State and isolation

`config.js` defines controller runtime paths. `TENANT_DIR` selects private user state, defaulting to `runtime/users/`. Tenant identity is derived from verified phone digits; LID/phone aliases resolve to the same private tenant. Groups get a separate tenant for each requester and group. No private DM account or browser profile enters a group.

Each engine runs under bubblewrap with separate user, process, mount, IPC and network namespaces, dropped capabilities, read-only application/dependency mounts, and only its own writable home, workspace, downloads, account cache and task queue. Host environment, WhatsApp credentials, global provider auth, other home directories and management sockets are not mounted. Session mappings, browser keys, job journals and delivery snapshots stay controller-private. The sandbox shares the host kernel; this does not provide VM separation or resource quotas.

Public outbound HTTP/HTTPS goes through a Unix-socket proxy. DNS is resolved and pinned by the controller, rejecting private, loopback, LAN and metadata addresses. The engine's HTTP API is reachable only over its own Unix socket, with no host TCP listener. There is no shared/remote engine fallback.

Chat session mappings survive restarts. A missing server session is recreated and relinked; a stale generation is aborted without deleting history. Legacy session restrictions are migrated only when they match the old router's marker. Billing and login failures preserve chat history.

Standing preferences and legacy knowledge remain scoped. New worker knowledge is read from only that tenant's state and filtered to its owner/group. A local shared flag does not publish across tenants. Only the requester's legacy Portal cache is migrated, once; future account linking and unlinking persist inside that engine. Browser state and encryption keys are private per tenant; authenticated group browsing is disabled.

Each worker gets its own output directory. Only that job's fresh deliverables are automatically collected. An explicit trailing `<attachments>["/app/workspace/path"]</attachments>` manifest can attach another existing file inside this tenant's workspace/downloads; it is removed before delivery. Host path mapping rejects traversal and symlink escapes. Files are opened, checked by descriptor, and copied to a controller-private spool before delivery or retries. Host state reads and output-directory creation also reject sandbox-controlled symlink escapes. SVG/image generation belongs inside the sandbox.

## Access policy

The configured admin has control powers. Other allowlisted owners and verified users have chat access without administrative privileges. Unverified direct messages get invite onboarding without a model session.

Groups must be activated by an admin. Once active, the assistant answers mentions, replies to its own messages, and allowed commands. Other group traffic and the account's own-device messages are ignored. Non-admin users are rate limited.

## Failures and delivery

Only text after the final tool call is used as the answer. Empty results never imply success. Provider errors use the configured fallback ladder, but a request with tool activity or an uncertain transport outcome is not replayed automatically.

Media delivery uses durable outbox records and retries failed sends. A queued send is not confirmed delivery. The scheduler records task origins across restarts and guards against processing the same burst twice.

Background journals record queued, running, completed, failed, cancelled and interrupted work separately from pending, submitted or uncertain delivery. Raw task prompts and input attachments are not copied into the journal; returned results are stored controller-private. On restart, unfinished work is marked interrupted and reported when WhatsApp reconnects. Uncertain deliveries are not blindly repeated. A user can explicitly resume the same worker history with missing information. Private scheduled model work uses the same worker path; private task ownership comes from its controller directory, not task JSON. Legacy model/file schedules without verified ownership must be recreated.

## Development

Run `npm run check` before committing. It checks source, scripts, tests, and OpenCode tool entrypoints, including untracked files. Tests use temporary state; archived tests are not discovered. CI runs the same command.

Production does not watch source files or announce restarts to chats. Restart deliberately through the process manager after deploying a change.

See [agent-flow research](agent-flow-research.md) for source comparisons, implemented behavior, and the remaining priorities.
