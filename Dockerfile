FROM node:24-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl bubblewrap ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g opencode-ai

COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright install --with-deps chromium

COPY . .
RUN install -d -o node -g node creds downloads workspace task-queue outbox uploads brain logs runtime
USER node

CMD ["node", "--env-file-if-exists=.env", "scripts/start.js"]
