# Operations

## Configuration

Copy the template through `npm run setup`, then edit `.env`. Runtime credentials and environment files are ignored by Git and Docker.

Every execution host needs Linux, working unprivileged user namespaces, bubblewrap, Node.js 22.21+ or 24.5+, native OpenCode and Playwright Chromium with its OS libraries. `npm run setup` checks the namespace capability and native executable. `OPENCODE_EXECUTABLE` can point at the native Linux executable; a shell/JavaScript wrapper is not accepted. Node 22.21+ or 24.5+ is required for built-in HTTP and fetch proxy support ([Node documentation](https://nodejs.org/learn/http/enterprise-network-configuration)).

`npm start` supervises only WhatsApp. Private engines start lazily, each with a private Unix socket and sanitized environment. Host provider logins, API keys and global MCP registrations are not inherited. The configured keyless free route was exercised locally. An explicitly configured paid/private provider needs a separate per-tenant provisioning design before use. A failed sandbox never falls back to host execution. `OPENCODE_URL` is for standalone diagnostics/legacy test fixtures, not a production shared-engine override.

Stopping/restarting the controller terminates its namespaces. `!restart` reloads WhatsApp, with private state preserved. Unfinished jobs become interrupted and generate a notice after reconnection; they are never silently replayed. Completed results awaiting delivery are submitted once, while uncertain sends remain uncertain. There is no automatic cross-machine migration or shared live state. Deploy and verify these prerequisites on each host separately; never run two controllers against the same WhatsApp credential/state tree.

## systemd

Use this unit with your process manager, replacing the repository and Node executable paths with their actual locations. Point the service at the managed launcher, not the old root entrypoint.

```ini
[Unit]
Description=Sangi WhatsApp assistant
After=network-online.target

[Service]
WorkingDirectory=/absolute/path/to/sangi
ExecStart=/absolute/path/to/node --env-file-if-exists=.env scripts/start.js
Restart=on-failure
RestartSec=5
KillMode=control-group
TimeoutStopSec=30

[Install]
WantedBy=default.target
```

## Docker

Native Linux is the verified deployment path. The image includes bubblewrap and Chromium, runs as an unprivileged user, and still requires nested unprivileged namespaces to work under the host's container security policy. The image has not been built or integration-tested in this change. Do not mount the Docker socket or grant blanket host privileges to work around a namespace failure.

When validating a container deployment, persist both controller state (`creds`, `outbox`, downloads, native task queue) and all of `runtime/users` and `runtime/jobs`. The runtime volume must be writable by the container user. Browser profiles, encryption keys, private histories, job journals and immutable delivery snapshots must move together. Runtime state and local archives are excluded from the build context.

## Maintenance

- `npm run check` runs syntax, import, and behavior checks without starting WhatsApp.
- `npm run sessions:compact` starts private engines and uses their configured model to compact tenant histories. Run it with the controller stopped; two processes must not own the same tenant sockets.
- `npm run backup -- --dry-run` previews copying the output directory to a dated snapshot. `BACKUP_DRIVE` defaults to `/mnt/Drive`; `WORKSPACE_DIR` selects the source. Run without `--dry-run` to copy.
- `scripts/knowledge-cli.js`, `scripts/portal-setup.js`, and the PORTAL scripts retain their documented commands in `AGENTS.md`.

The local cleanup archive contains retired routing code, its obsolete tests, the old startup script, and one-off generated artifacts. It is not imported, tested, or shipped.

Back up `runtime/users`, `runtime/jobs`, controller credentials and outbox together using encrypted storage. The output backup command covers its selected output directory, not all private tenant state. Keep legacy data until migration is verified: old shared OpenCode sessions and browser profiles are deliberately not imported into private engines. Only the requester's own legacy Portal cache is seeded once. Re-link other accounts privately. Legacy model/file schedules without proven ownership must be recreated; direct text reminders continue normally.
