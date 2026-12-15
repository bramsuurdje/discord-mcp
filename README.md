<img src="assets/icon.svg" width="64" height="64" alt="">

# discord-mcp

A local, searchable archive of one Discord account, with an MCP server on top so an AI agent can read it, search it and send messages through it.

```
discord-sync  ──►  SQLite (FTS5)  ◄──  discord-mcp
```

`discord-sync` is a daemon that logs in with the account's token, copies everything the account can see into a SQLite database, and carries out queued actions. `discord-mcp` is an MCP server that reads that database and queues actions in it. Only the daemon talks to Discord, and it never sends more than one request per second.

> Automating a user account is against Discord's terms of service and can get the account banned. This is meant for a secondary account you are prepared to lose.

## How it works

On its first start the daemon runs one full sync: it lists the account's servers, channels, DMs and threads, and stores the newest messages of each. After that it walks backwards through history in the background, one page of 100 messages per request, until every channel is stored back to its first message. Backfill goes DMs first, then deepens all channels evenly, so recent history everywhere arrives before old history anywhere. All progress is kept in the database, so a restart continues where it stopped.

After the initial sync nothing is fetched automatically. The database catches up with Discord only when an agent calls the `sync` tool, for the whole account, one server, or one channel. When there is nothing queued and nothing left to backfill, the daemon sends no requests at all.

Writes go through an outbox. `send_message`, `edit_message`, `delete_message`, `react`, `sync` and attachment downloads each insert a row into the `outbox` table. The daemon executes rows in order and writes back the result or Discord's error. The MCP tool waits a few seconds for that result, so an agent normally sees the real outcome. A queued action goes ahead of backfill and of a running sync. A queued sync does too when it is narrower than the one running: a channel sync cuts in front of a server or full sync, and a server sync in front of a full one. The wider sync pauses, resumes afterwards, and skips whatever the narrower one already fetched. Syncs of the same width run in the order they were queued.

### Staying friendly to the Discord API

- One serial queue carries every request, including attachment downloads. A request starts only when the previous one has finished and at least `DISCORD_REQUEST_INTERVAL_MS` has passed since it started. The interval cannot be configured below 1000 ms.
- On a 429 the daemon waits for the `retry_after` Discord gives (plus a small margin) and then retries the same request. Nothing else is sent while it waits.
- A 429 also slows its route down for good. Some routes (thread search, for one) allow less than one request per second and do not announce it in headers. Each 429 adds the wait Discord asked for to the spacing between requests to that route, in every channel, so the route settles at a pace Discord accepts instead of being refused every other request. Other routes keep the normal pace. The learned spacing is kept in memory: after a restart each such route costs one 429 to learn again.
- Every 429 is logged with its route (method and path template), `X-RateLimit-Scope`, `X-RateLimit-Bucket`, the wait, and the spacing the route is held to from then on.
- When a response reports an exhausted rate-limit bucket, the next request waits for the bucket to reset.
- Server errors and network failures are retried with exponential backoff, up to five attempts.
- A 403 or 404 on a channel marks it unreadable and it is not requested again. Server channel lists include channels the account cannot open, so this is how they are found: one refused request each.
- A 401 means the token is dead. The daemon records the error, stops sending requests and stays idle, so a restart policy cannot hammer Discord with a bad token. Fix the token and restart the container.

## Run it with Docker

One image runs both processes. `docker-compose.yml` starts it twice and gives both containers the same `discord-data` volume, which holds the database and downloaded attachments.

```sh
cp .env.example .env
# set DISCORD_TOKEN and MCP_AUTH_TOKEN (openssl rand -hex 32)
docker compose up -d --build
docker compose logs -f sync
```

The MCP server listens on port 3000 and is published on `127.0.0.1:3000` by default. Set `MCP_PUBLISH=0.0.0.0:3000` to reach it from other machines. It speaks plain HTTP, so put it behind a reverse proxy with TLS or keep it on a private network.

`DISCORD_TOKEN` is the value of the `Authorization` header the Discord web app sends. Open the app in a browser, open the developer tools, look at any request to `/api` in the Network tab and copy that header.

### Connect an MCP client

Over HTTP (Streamable HTTP at `/mcp`, bearer token required):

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

`GET /health` answers 200 without authentication and returns no data.

## Run it without Docker

You need [Bun](https://bun.sh) 1.4 or newer.

```sh
bun install
DISCORD_TOKEN=... bun run sync   # the daemon, keep it running
bun run mcp                      # the MCP server on stdio
```

Both read and write `./data` unless `DATA_DIR` says otherwise. Start the daemon first: it creates and migrates the database, and the MCP server refuses to start without one.

To let an MCP client spawn the server over stdio:

```sh
claude mcp add discord --env DATA_DIR=/path/to/data -- bun run /path/to/discord-mcp/src/mcp/main.ts
```

## Configuration

Everything is set through environment variables. An empty value counts as unset.

| Variable                       | Default                      | Meaning                                                                                                                             |
| ------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                | required                     | Token of the account to mirror. Only the daemon reads it.                                                                           |
| `DISCORD_REQUEST_INTERVAL_MS`  | `1000`                       | Minimum gap between two requests. Values below 1000 are rejected.                                                                   |
| `DISCORD_USER_AGENT`           | `discord-mcp/0.1`            | User-Agent sent to Discord.                                                                                                         |
| `SYNC_DMS`                     | `true`                       | Sync DMs and group DMs.                                                                                                             |
| `SYNC_THREADS`                 | `true`                       | Sync threads and forum posts.                                                                                                       |
| `SYNC_THREAD_INTERVAL_SECONDS` | `21600`                      | A full sync re-scans a channel for threads only when its last scan is older than this. Syncing a single channel always re-scans it. |
| `SYNC_INCLUDE_GUILDS`          | empty                        | Comma-separated server ids. When set, only these are synced.                                                                        |
| `SYNC_EXCLUDE_GUILDS`          | empty                        | Server ids to skip.                                                                                                                 |
| `SYNC_EXCLUDE_CHANNELS`        | empty                        | Channel ids to skip. Excluding a category or a channel also excludes the channels and threads under it.                             |
| `MCP_TRANSPORT`                | `stdio`                      | `stdio` or `http`.                                                                                                                  |
| `MCP_HOST`                     | `0.0.0.0`                    | Listen address in HTTP mode.                                                                                                        |
| `MCP_PORT`                     | `3000`                       | Listen port in HTTP mode.                                                                                                           |
| `MCP_AUTH_TOKEN`               | required for `http`          | Bearer token clients must send. At least 16 characters.                                                                             |
| `DATA_DIR`                     | `./data` (`/data` in Docker) | Holds `discord.db` and `attachments/`.                                                                                              |
| `LOG_LEVEL`                    | `info`                       | `debug`, `info`, `warn` or `error`. Logs are JSON lines on stderr.                                                                  |

Excluded servers and channels are still listed in the archive, but their messages are not fetched. A changed exclusion takes effect when the daemon restarts.

## Tools

The server tells the agent to start with `status`. Output is compact text that shows names next to the ids needed for the next call. Lists are paged. Time parameters accept a message id, an ISO 8601 date or datetime, or an age such as `30m`, `12h`, `7d`.

Reading:

| Tool                           | What it does                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                       | Account, daemon health, time of the last full sync, archive totals, backfill progress, outbox depth.                                                                                                          |
| `list_guilds`                  | Servers with channel and message counts.                                                                                                                                                                      |
| `list_channels`                | Channels, DMs and threads. Filter by server, kind, parent or name.                                                                                                                                            |
| `get_channel`                  | One channel in detail: topic, stored date range, sync coverage, top authors, threads.                                                                                                                         |
| `read_messages`                | A channel transcript, with cursors for older and newer pages. Says when history is still backfilling or when Discord has newer messages than stored.                                                          |
| `search_messages`              | Full-text search across the archive, with filters for server, channel, author, mentions, DMs, attachments, pins and time. Without a query it browses by filter, which covers "what happened since yesterday". |
| `get_message`                  | One message in full: content, embeds, attachments, reactions, the message it replies to, a jump link.                                                                                                         |
| `list_attachments`             | Attachments filtered by channel, server, author, content type, filename or time.                                                                                                                              |
| `get_attachment`               | Returns a file, downloading it first if needed. Images up to 3 MB come back as images, text files as text, anything else as metadata and a path.                                                              |
| `find_users`, `get_user`       | Search people by name; one person's profile, activity and DM channel.                                                                                                                                         |
| `describe_schema`, `query_sql` | The database schema, and a read-only SQL query for counts, rankings and other questions the other tools do not answer.                                                                                        |

Writing (all queued through the outbox):

| Tool                             | What it does                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `sync`                           | Catches the archive up with Discord: everything, one server, or one channel. One channel takes seconds, everything can take minutes. |
| `send_message`                   | Sends a message, optionally as a reply, to a channel that is already in the archive.                                                 |
| `edit_message`, `delete_message` | Edits or deletes one of the account's own messages.                                                                                  |
| `react`                          | Adds or removes a reaction.                                                                                                          |
| `list_outbox`, `cancel_outbox`   | Shows queued and recent actions with their result or error; cancels one that has not started.                                        |

Search queries use a small grammar: bare words must all match, `"quoted phrases"` match exactly, `prefix*` matches word beginnings, `OR` separates alternatives, and `-word` excludes. The index ignores case and accents.

`query_sql` runs a single `SELECT` on a separate read-only connection in a child process. It caps rows and output size and kills the query after 10 seconds.

## The database

`DATA_DIR/discord.db` is an ordinary SQLite database in WAL mode. The schema is defined in [src/db/schema.ts](src/db/schema.ts) and the migrations are in [drizzle/](drizzle).

- Ids are Discord snowflakes stored as integers. A message's send time is not a column: it is encoded in the id, `(id >> 22) + 1420070400000` in Unix milliseconds.
- `messages_view` joins messages with author, channel and server names and adds a readable `sent_at`. It is the easiest thing to query by hand.
- `messages_fts` is an FTS5 index over message text, embed text, attachment names and forwarded content. Triggers keep it in sync.
- Attachments are stored as metadata. Files are downloaded on demand into `DATA_DIR/attachments/<attachment id>/`.
- The database belongs to one account. When the token is for a different account than the one that created the database, the daemon records the mismatch and sends nothing.

To back up a running archive:

```sh
sqlite3 data/discord.db ".backup backup.db"
```

## Limits

- There is no gateway connection, so nothing arrives in real time. New messages appear after a `sync`.
- Edits, deletions and reactions on messages that are already stored are not picked up later, except for the ones made through this server.
- The server members list is not available to a user token over HTTP. People appear in the archive once they have written a message, been mentioned, or are in a DM.
- `send_message` cannot open a new DM. It only writes to channels that already exist in the archive. File uploads are not supported.
- Files that are neither images nor text are returned as a path inside the data volume, which a remote MCP client cannot open.
- Nothing here has run against the real Discord API yet. The test suite uses a fake Discord server. Two details in particular are assumptions: thread listing stops at offset 9975 per channel, and refreshing an expired attachment URL relies on `GET /channels/{id}/messages?around={message}&limit=1` returning that message.
- The Docker image has not been built or run on the machine it was developed on, which has no Docker.

## Development

```sh
bun run check          # typecheck, lint, format check, tests
bun run typecheck      # tsc
bun run lint           # oxlint
bun run format         # oxfmt
bun test
bun run db:generate    # new migration after changing src/db/schema.ts
```

Linting is Oxlint with [anti-slop](https://github.com/dmmulroy/anti-slop), a set of rules against loosely typed TypeScript. The plugin is vendored in `tools/oxlint/anti-slop`, with its origin recorded in `UPSTREAM.md` there. `oxlint` and `@oxlint/plugins` are pinned to the same version and have to be upgraded together.

```
src/config.ts     environment variables for both processes
src/db/           schema, migrations runner, the outbox contract
src/discord/      rate limiter, HTTP client, response schemas
src/sync/         the daemon: sync runs, backfill, outbox actions
src/mcp/          the MCP server and its tools
test/             fake Discord server, daemon tests, end-to-end test
drizzle/          SQL migrations, including the FTS index and views
```

The tests never contact Discord. `test/fake-discord.ts` is an in-memory Discord API that records every request, and `test/e2e.test.ts` runs the real daemon and a real MCP client against it.
