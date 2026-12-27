# One image for both processes. docker-compose.yml runs it twice:
# once as discord-sync (the default command) and once as discord-mcp.
FROM oven/bun:1.4-slim

WORKDIR /app

COPY package.json bun.lock ./
# onnxruntime-node ships its binaries for every platform (over 100 MB). They go in
# the same layer, along with Bun's cache, which holds hard links to the same files.
RUN bun install --frozen-lockfile --production \
	&& cd node_modules/onnxruntime-node/bin/napi-v6 \
	&& rm -rf darwin win32 \
	&& find linux -mindepth 1 -maxdepth 1 ! -name "$(bun -p process.arch)" -exec rm -r {} + \
	&& rm -rf /root/.bun/install/cache

# Fails the build, not the daemon, when a native library is missing on this platform.
RUN ORT_DISABLE_TELEMETRY=1 bun -e 'await import("onnxruntime-node"); await import("@napi-rs/canvas")'

COPY drizzle ./drizzle
COPY models ./models
COPY src ./src

ENV DATA_DIR=/data
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data

USER bun

CMD ["bun", "run", "src/sync/main.ts"]
