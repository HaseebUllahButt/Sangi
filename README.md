# Sangi — personal AI assistant over WhatsApp

A WhatsApp bot that pairs your number with an AI assistant (via [opencode](https://opencode.ai)). It handles messages, voice notes, images, scheduled tasks, bursts, and file delivery.

## Quick start (server)

Requires: **Node.js 20.6+**.

```bash
git clone https://github.com/HaseebUllahButt/Sangi.git
cd Sangi
./setup.sh
```

The script installs npm deps, installs the opencode brain if missing, and generates `.env` for you.

Then edit `.env`:

| Variable | What it is |
|---|---|
| `GROQ_API_KEY` | Groq key for voice-note transcription (free at console.groq.com) |
| `ALLOWED_NUMBERS` | Owner number(s), comma-separated, digits only — owners get full access; unknown direct messages only get invite onboarding |
| `OPENCODE_URL` | Brain server URL (default `http://127.0.0.1:4096`) |
| `PAIR_PHONE_NUMBER` | Set to your number to get an 8-digit pairing code instead of a QR (handy headless) |
| `BROWSER_STATE_KEY` | Base64-encoded 32-byte key for encrypted browser state |
| `BROWSER_STATE_DIR` | Optional directory for encrypted browser state |
| `BROWSER_EXECUTABLE_PATH` | Optional Chromium executable path |

Start it:

```bash
npm start
```

On first run the bot prints a QR code (or pairing code) — scan it in WhatsApp → Linked Devices. That's it.

## What it does

- Chat AI replies in your language, personality in `AGENTS.md`
- Voice notes transcribed via Groq (`.ogg`)
- Incoming images are passed to the assistant for inspection
- Unknown direct messages get invite-code onboarding without an LLM session
- Scheduled tasks: drop JSON into `task-queue/` (see `AGENTS.md`)
- Burst/multi-message sends, file delivery through `workspace/`

## Running as a service (optional)

```bash
sudo tee /etc/systemd/system/sangi.service >/dev/null <<'EOF'
[Unit]
Description=Sangi WhatsApp bot
After=network-online.target

[Service]
WorkingDirectory=/opt/Sangi
ExecStart=/usr/bin/node --env-file=.env index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl enable --now sangi
```

The bot auto-starts the opencode brain (`npm run brain`) when needed, or run it yourself and set `OPENCODE_URL`.

## Running with Docker

No node/python on the host needed — everything (brain included) runs in one container:

```bash
git clone https://github.com/HaseebUllahButt/Sangi.git
cd Sangi
cp .env.example .env   # fill in GROQ_API_KEY / ALLOWED_NUMBERS

docker build -t sangi .
docker run -d --name sangi \
  --env-file .env \
  -v $PWD/creds:/app/creds \
  -v $PWD/workspace:/app/workspace \
  -v $PWD/downloads:/app/downloads \
  -v $PWD/task-queue:/app/task-queue \
  -v $PWD/outbox:/app/outbox \
  sangi
```

Check the QR:

```bash
docker logs -f sangi     # QR / pairing code appears here
```

Volumes keep your WhatsApp session and files after container restarts.
