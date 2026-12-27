<img src="assets/hero.png" alt="discord-mcp: a Discord account mirrored to SQLite, for agents to search, read and send over MCP">

# discord-mcp

Mirrors one Discord account into a local SQLite database and puts an MCP server on top, so an AI agent can search it, read it and send messages through it.

```
discord-sync  ──►  SQLite (FTS5)  ◄──  discord-mcp
```

`discord-sync` is a daemon that logs in with the account token, copies everything the account can see and carries out queued actions. `discord-mcp` reads the database and queues actions in it. Only the daemon talks to Discord, at most once per second.

> [!WARNING]
> Automating a user account is against Discord's terms of service and can get the account banned. The daemon is built to be as gentle on the Discord API as it can be (one request at a time, at most one per second, backing off on every rate limit), but that lowers the risk rather than removing it. Use it at your own risk; the authors are not liable for banned accounts or any other damage.
>
> This project is not affiliated with, endorsed by or sponsored by Discord Inc. Discord is a trademark of Discord Inc.

## Why a local copy?

The simple version of this would be an MCP server that calls Discord every time the agent asks something. That gets slow fast. To stay inside Discord's rate limits we send at most one request per second, so a question like "what did I miss this week?" across a few dozen channels would leave the agent waiting, and asking it again would fetch the same messages all over again.

So the daemon copies everything once and only goes back to Discord when you ask it to sync. Reads and searches hit SQLite and answer right away, and Discord only sees requests that actually fetch something new.

## How it works

On first start the daemon lists every server, channel, DM and thread and stores the newest messages of each. It then backfills history in pages of 100, DMs first and then all channels evenly, so recent messages everywhere arrive before old ones anywhere. Progress is stored in the database, so a restart continues where it stopped.

After that, nothing is fetched until an agent calls `sync` for the whole account, one server or one channel. With nothing queued, nothing left to backfill and no [images](#images) left to read, the daemon is silent.

Writes go through an `outbox` table: `send_message`, `edit_message`, `delete_message`, `react`, `sync` and attachment downloads each add a row. The daemon runs rows in order and writes back the result or Discord's error. The tool waits a few seconds for it, so the agent usually sees the real outcome.

Queued actions run before backfill. A narrower sync cuts in front of a wider one (channel before server before full); the wider one resumes afterwards and skips what was just fetched. Syncs of the same width run in queue order.

### Images

Once history is complete, the daemon reads the text in every archived image, newest first. A search then finds a screenshot by what is written in it. This runs on your machine with a small [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) model that ships with the project; nothing is sent anywhere. It reads PNG, JPEG, WebP, AVIF and the first frame of GIFs, in most languages with a Latin, Chinese or Japanese script.

Discord sees one download per image, plus now and then a request to renew expired links, in the same one-per-second queue as everything else. Files are deleted after they are read. Reading takes a few seconds per image, one at a time, and up to about 650 MB of memory for a large photo. Set `IMAGE_OCR=false` to turn it off.

OCR says nothing about a photo without text. For that, set `OPENROUTER_API_KEY` and every image also gets a short description from a vision model on [OpenRouter](https://openrouter.ai). The default, `qwen/qwen4-35b-a3b`, costs about $0.03 per 1,000 images. `OPENROUTER_MODEL` picks another one; it has to take images and be able to run without reasoning.

- With a key, your images leave your machine, the ones from private messages included. They are scaled down to 1024 pixels and sent without filename, author or message text, and only to providers that OpenRouter lists as not collecting prompts.
- Set the key before the first start if you want descriptions. Adding it later works, but downloads every image a second time.
- If OpenRouter fails (no credit, wrong model), text is still read and descriptions are tried again later. `status` shows the last error.

### Rate limits

Every request, attachment downloads included, goes through one serial queue, at least `DISCORD_REQUEST_INTERVAL_MS` apart (1000 ms minimum).

- On a 429 the daemon waits out `retry_after` and retries, sending nothing else meanwhile. It also adds that wait to the spacing for that route from then on, because some routes (thread search, for example) allow less than one request per second without saying so in headers. This spacing lives in memory, so after a restart each slow route costs one 429 to relearn. Every 429 is logged with its route, `X-RateLimit-Scope`, `X-RateLimit-Bucket`, the wait and the new spacing.
- When a response reports an exhausted bucket, the next request waits for the reset.
- Server errors and network failures are retried with exponential backoff, up to five attempts.
- A 403 or 404 marks a channel unreadable and it isn't requested again. Server channel lists include channels the account can't open, so each of those costs one refused request.
- A 401 means the token is dead. The daemon records it and goes idle so a restart policy can't hammer Discord. Fix the token and restart.

## Run it with Docker

One image runs both processes, published as `ghcr.io/bramsuurdje/discord-mcp` for amd64 and arm64. `docker-compose.yml` starts it twice on a shared `discord-data` volume that holds the database and downloaded attachments. You don't need to clone the repo:

```sh
curl -O https://raw.githubusercontent.com/bramsuurdje/discord-mcp/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/bramsuurdje/discord-mcp/main/.env.example
# set DISCORD_TOKEN and MCP_AUTH_TOKEN (openssl rand -hex 32)
docker compose up -d
docker compose logs -f sync
```

`latest` follows main. To pin a release, change the tag in `docker-compose.yml` to a version such as `0.1.0`.

The MCP server is published on `127.0.0.1:3000`. Set `MCP_PUBLISH=0.0.0.0:3000` to reach it from other machines. It speaks plain HTTP, so keep it on a private network or behind a TLS proxy.

To get `DISCORD_TOKEN`, open Discord in a browser, open the Network tab in the developer tools and copy the `Authorization` header from any request to `/api`.

### Connect an MCP client

The endpoint is Streamable HTTP at `/mcp` with a bearer token:

```sh
claude mcp add --transport http discord http://<host>:3000/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

```json
{
	"mcpServers": {
		"discord": {
			"type": "http",
			"url": "http://<host>:3000/mcp",
			"headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
		}
	}
}
```

`GET /health` returns 200 without authentication.

## Run it without Docker

Requires [Bun](https://bun.sh) 1.4 or newer.

```sh
bun install
DISCORD_TOKEN=... bun run sync   # the daemon, keep it running
bun run mcp                      # the MCP server on stdio
```

Both use `./data` unless `DATA_DIR` is set. Start the daemon first: it creates and migrates the database, and the MCP server won't start without one.

To let a client spawn the server over stdio:

```sh
claude mcp add discord --env DATA_DIR=/path/to/data -- bun run /path/to/discord-mcp/src/mcp/main.ts
```

## Configuration

All settings are environment variables. Empty counts as unset.

| Variable                       | Default                      | Meaning                                                                          |
| ------------------------------ | ---------------------------- | -------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                | required                     | Token of the account to mirror. Only the daemon reads it.                        |
| `DISCORD_REQUEST_INTERVAL_MS`  | `1000`                       | Minimum gap between requests. Can't go below 1000.                               |
| `DISCORD_USER_AGENT`           | Chrome on Windows            | User-Agent sent to Discord.                                                      |
| `SYNC_DMS`                     | `true`                       | Sync DMs and group DMs.                                                          |
| `SYNC_THREADS`                 | `true`                       | Sync threads and forum posts.                                                    |
| `SYNC_THREAD_INTERVAL_SECONDS` | `21600`                      | How stale a channel's thread scan must be before a full sync rescans it.         |
| `SYNC_INCLUDE_GUILDS`          | empty                        | Comma-separated server ids. If set, only these are synced.                       |
| `SYNC_EXCLUDE_GUILDS`          | empty                        | Server ids to skip.                                                              |
| `SYNC_EXCLUDE_CHANNELS`        | empty                        | Channel ids to skip. Excluding a category or channel also skips what's under it. |
| `IMAGE_OCR`                    | `true`                       | Read the text in every archived image. See [Images](#images).                    |
| `OPENROUTER_API_KEY`           | empty                        | If set, images are sent to OpenRouter for a description.                         |
| `OPENROUTER_MODEL`             | `qwen/qwen4-35b-a3b`         | Vision model that describes them.                                                |
| `MCP_TRANSPORT`                | `stdio`                      | `stdio` or `http`.                                                               |
| `MCP_HOST`                     | `0.0.0.0`                    | Listen address in HTTP mode.                                                     |
| `MCP_PORT`                     | `3000`                       | Listen port in HTTP mode.                                                        |
| `MCP_AUTH_TOKEN`               | required for `http`          | Bearer token, at least 16 characters.                                            |
| `DATA_DIR`                     | `./data` (`/data` in Docker) | Holds `discord.db` and `attachments/`.                                           |
| `LOG_LEVEL`                    | `info`                       | `debug`, `info`, `warn` or `error`. JSON lines on stderr.                        |

Syncing a single channel always rescans its threads. Excluded servers and channels still show up in listings, but their messages aren't fetched. Exclusion changes apply after a daemon restart.

## Tools

Agents are told to start with `status`. Output is compact text with names next to the ids the next call needs, and lists are paged. Time parameters take a message id, an ISO 8601 date or datetime, or an age like `30m`, `12h` or `7d`.

| Tool                             | What it does                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                         | Account, daemon health, last full sync, archive totals, backfill progress, outbox depth.                                                                                                          |
| `list_guilds`                    | Servers with channel and message counts.                                                                                                                                                          |
| `list_channels`                  | Channels, DMs and threads, filtered by server, kind, parent or name.                                                                                                                              |
| `get_channel`                    | Topic, stored date range, sync coverage, top authors and threads of one channel.                                                                                                                  |
| `read_messages`                  | A paged transcript. Flags when history is still backfilling or Discord has newer messages.                                                                                                        |
| `search_messages`                | Full-text search, text in images included, with filters for server, channel, author, mentions, DMs, attachments, pins and time. Without a query it just filters, e.g. everything since yesterday. |
| `get_message`                    | One message with embeds, attachments, reactions, the message it replies to and a jump link.                                                                                                       |
| `list_attachments`               | Attachments filtered by channel, server, author, content type, filename, image text or time.                                                                                                      |
| `get_attachment`                 | Downloads if needed. Images up to 3 MB come back as images, text as text, anything else as metadata and a path.                                                                                   |
| `find_users`, `get_user`         | Search people by name; one person's profile, activity and DM channel.                                                                                                                             |
| `describe_schema`, `query_sql`   | The schema, and read-only SQL for anything the other tools don't cover.                                                                                                                           |
| `sync`                           | Catch up with Discord: everything, one server or one channel. A channel takes seconds, everything minutes.                                                                                        |
| `send_message`                   | Send a message or reply to a channel already in the archive.                                                                                                                                      |
| `edit_message`, `delete_message` | Edit or delete one of the account's own messages.                                                                                                                                                 |
| `react`                          | Add or remove a reaction.                                                                                                                                                                         |
| `list_outbox`, `cancel_outbox`   | Recent and queued actions with their result; cancel one that hasn't started.                                                                                                                      |

`sync` and everything below it go through the outbox.

Search syntax: bare words must all match, `"quoted phrases"` match exactly, `prefix*` matches word starts, `OR` separates alternatives and `-word` excludes. Case and accents are ignored.

`query_sql` runs a single `SELECT` on a read-only connection in a child process, with row and output caps and a 10 second timeout.

## The database

`DATA_DIR/discord.db` is plain SQLite in WAL mode. The schema is in [src/db/schema.ts](src/db/schema.ts), migrations in [drizzle/](drizzle).

- Ids are Discord snowflakes stored as integers. Send time isn't a column; it's in the id: `(id >> 22) + 1420070400000` Unix ms.
- `messages_view` adds author, channel and server names and a readable `sent_at`. Start here when querying by hand.
- `messages_fts` is an FTS5 index over message text, embeds, attachment names, forwarded content and text read from images, kept current by triggers.
- What was read from an image is on its `attachments` row: `ocr_text` and `ai_description`.
- Attachments are stored as metadata. Files download on demand into `DATA_DIR/attachments/<attachment id>/`. Images are also downloaded to be read, and deleted right after.
- A database belongs to one account. If the token belongs to someone else, the daemon records the mismatch and sends nothing.

Backing up a running archive:

```sh
sqlite3 data/discord.db ".backup backup.db"
```

## Limits

- No gateway connection, so nothing is real time. New messages show up after a `sync`.
- Edits, deletions and reactions on already stored messages aren't picked up, unless they were made through this server.
- User tokens can't list server members over HTTP. People appear once they've written, been mentioned or are in a DM.
- `send_message` can't open new DMs or upload files.
- Files that are neither images nor text come back as a path in the data volume, which a remote client can't open.

## Development

```sh
bun run check          # typecheck, lint, format check, tests
bun run typecheck      # tsc
bun run lint           # oxlint
bun run format         # oxfmt
bun test
bun run db:generate    # new migration after changing src/db/schema.ts
```

To run local changes in Docker, build the image under the same name before starting compose: `docker build -t ghcr.io/bramsuurdje/discord-mcp:latest .`

CI runs `bun run check` and builds the image on every push and pull request. Pushes to main publish `:latest`, and a `vX.Y.Z` tag publishes `:X.Y.Z` and `:X.Y`.

Linting uses Oxlint with [anti-slop](https://github.com/dmmulroy/anti-slop), vendored in `tools/oxlint/anti-slop` (origin in its `UPSTREAM.md`). Upgrade `oxlint` and `@oxlint/plugins` together; they're pinned to the same version.

```
src/config.ts     environment variables for both processes
src/db/           schema, migrations runner, outbox contract
src/discord/      rate limiter, HTTP client, response schemas
src/sync/         the daemon: sync runs, backfill, image reading, outbox actions
src/images/       reads one image: OCR in a child process, OpenRouter descriptions
models/           the OCR model
src/mcp/          the MCP server and its tools
test/             fake Discord server, daemon tests, end-to-end test
drizzle/          SQL migrations, including the FTS index and views
```

Tests never contact Discord. `test/fake-discord.ts` is an in-memory Discord API that records every request, and `test/e2e.test.ts` runs the real daemon and a real MCP client against it.

## License

[MIT](LICENSE)
