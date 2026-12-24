# Raasta Cloud

Self-hosted TypeScript sync service for the cloud workspace in Raasta Notes.
One server hosts one small workspace for trusted devices. Hocuspocus handles
WebSockets, Yjs merges edits and PostgreSQL stores the binary Yjs state.

## Local setup

Install Docker with Compose and Buildx. For a new installation, generate
the two secrets once in this directory. Keep the file private and back it up.
Changing the database password here does not update an existing volume.

```sh
(umask 077; set -C; printf 'SYNC_KEY=%s\nPOSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 24)" > .env)
docker compose up -d --build
curl -f http://127.0.0.1:1234/health
```

If Docker requires elevated access, prefix the Docker commands with sudo.
To include the frontend, check out the cloud-enabled Raasta Notes branch
in ../raasta-notes and use the combined stack instead.

```sh
docker compose -f compose.yaml -f compose.notes.yaml up -d --build
docker compose -f compose.yaml -f compose.notes.yaml ps
```

Open http://localhost:8080 and choose Workspaces → Open cloud workspace.
Leave the server at ws://localhost:1234 and paste only the SYNC_KEY value.
Repeat in another browser profile to test sync. The app always starts
in Browser. Reopen Cloud with the same URL and key to resume local edits.

To stop both images and PostgreSQL while keeping the data volume, run
`docker compose -f compose.yaml -f compose.notes.yaml down`.
Back up PostgreSQL separately. Sync propagates deletions.

## Scope

- Ports bind to loopback. For another physical device, serve Notes over
  HTTPS and proxy the WebSocket through a trusted TLS endpoint using wss://.
  Use a private network for this prototype. Keep PostgreSQL internal.
- Anyone with the key has full read, write and delete access. No accounts,
  public links, end-to-end encryption or per-note permissions yet.
  Rotating the key does not erase previously cached copies. Sync pending
  offline edits before rotation since a new key opens a different cache.
- One server process owns the Yjs document named `workspace`. Each client
  loads the whole workspace. Limit WebSocket messages to 16 MiB. Keep
  workspaces small. The server batches PostgreSQL snapshots for up to
  two seconds. Connection status does not guarantee durable storage.
- Concurrent text edits merge. Deleting a note wins over offline edits to
  that note. Folder changes use whole records. Concurrent moves or renames
  may require manual organization.

## Development

Use Node 24 and pnpm 12.28.0. Run `pnpm install --frozen-lockfile`,
`pnpm build`, then `pnpm start` with DATABASE_URL and SYNC_KEY exported.
HOST defaults to 127.0.0.1 and PORT to 1234. Startup creates the table.
GET /health checks database reachability.

`pnpm test` builds and runs tests. Set TEST_DATABASE_URL to a disposable
PostgreSQL database to include client authentication, replication and restart
testing. The integration test creates and removes its own schema.
