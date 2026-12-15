# One image for both processes. docker-compose.yml runs it twice:
# once as discord-sync (the default command) and once as discord-mcp.
FROM oven/bun:1.4-slim

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY drizzle ./drizzle
COPY src ./src

ENV DATA_DIR=/data
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data

USER bun

CMD ["bun", "run", "src/sync/main.ts"]
