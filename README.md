# Raasta Cloud

Self-hosted TypeScript sync service for the cloud workspace in Raasta Notes.
One server supports multiple accounts, private workspaces, live note
sharing and revocable read-only snapshots. Hocuspocus handles WebSockets, Yjs merges edits and
PostgreSQL stores user records, sessions, workspaces and published copies.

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

Open http://localhost:8080 and choose Workspaces → Cloud account →
Create account. Keep ws://localhost:1234, register, create a workspace
and open it. Log in using the same account in another browser profile
to test sync. The app starts in Browser on reload.

Existing installations retain their original key workspace under Workspaces →
Open cloud workspace. Use the same URL and SYNC_KEY. No account is assigned
that workspace automatically. To copy notes into a private workspace,
export Markdown from the key workspace and import into the destination.
The upgrade creates new tables without rewriting the existing Yjs state.

To stop both images and PostgreSQL while keeping the data volume, run
`docker compose -f compose.yaml -f compose.notes.yaml down`.
Back up PostgreSQL separately. Sync propagates deletions.

## Access model and limits

- Compose binds to loopback. For other devices use HTTPS for Notes and
  proxy both HTTP and WebSocket traffic to the same Cloud origin with TLS.
  Configure NOTES_ORIGINS as comma-separated exact frontend origins, for
  example `https://notes.example`. The default allows localhost and loopback
  development origins. Keep PostgreSQL internal. Use a private deployment.
- Registration is open to clients that can reach the server. Email serves
  as a login identifier. Verification, recovery, quotas and billing are not
  implemented. Login and registration together allow 20 requests per minute
  per peer IP per process. A reverse proxy can make clients share a limit.
- Each account has private workspaces. The server checks the owner on
  WebSocket admission and on each share-management request. A session lasts
  30 days. Online logout revokes that token and closes its active streams.
  Other sessions stay signed in. Browser caches survive logout. Use a trusted
  device. The service does not provide end-to-end encryption.
- The legacy SYNC_KEY still grants full access to the original workspace
  only. Changing that key changes its local cache identity. Sync offline
  edits before rotating it.
- Workspace owners can invite registered accounts to one note. Confirm the
  account with each recipient first. Anyone can register an unused email
  address. Invites appear in **Shared with me** and send no email.
  Notes has retired its standalone collaboration editor. New invitations
  from Notes grant Viewer access and recipients can follow edits in real time.
  The server still supports Editor grants, presence and cursors for compatible
  clients. Existing editors retain write access until downgraded or removed.
  Changing a role or removing access disconnects that account from the room.
  Deleting the note revokes all live invitations. Readers can keep copies.
- Each live room has its own Yjs document. A server-side connection to the
  owner's workspace mirrors the note body while the room is loaded. On
  opening a room, the workspace supplies the latest text. Invited users
  receive the title in their inbox and the body in the room. Folders, tags
  and other notes stay private. Published copies update separately.
- One server process owns the Yjs documents. Each device loads the entire
  selected workspace. Keep workspaces small. The socket accepts messages
  up to 16 MiB. PostgreSQL snapshots are batched for up to two seconds.
  Deleting a note wins over offline edits to that note.
- Anyone with a published link can fetch its copy without a login. The link
  exposes the title, Markdown and publication time. It does not grant sync
  access. Republish to update the same URL. Revoke explicitly to stop future
  reads, including after deleting the original note. Existing copies remain
  with readers. Protect the database, backups and logs. Redact public share
  tokens from reverse-proxy access logs. Localhost links work only locally.

## API

The client derives the HTTP base URL from the root WebSocket URL.
All API bodies are JSON. Send a bearer token for private routes.

| Method and path | Purpose |
| --- | --- |
| POST /api/register or /api/login | Exchange email and password for a session |
| POST /api/logout | End the current session |
| GET or POST /api/workspaces | List or create private workspaces |
| GET /api/shared-with-me | List live notes shared with the current account |
| GET /api/workspaces/:id/notes/:noteId/collaborators | List accounts and roles for a note as its owner |
| PUT /api/workspaces/:id/notes/:noteId/collaborators | Set access by `email` and `role` (`viewer`, `editor` or `remove`) as the owner |
| GET /api/workspaces/:id/shares | List published links, including copies of deleted notes |
| PUT /api/workspaces/:id/shares/:noteId | Publish or replace an explicit title and Markdown snapshot |
| DELETE /api/workspaces/:id/shares/:noteId | Revoke a link |
| GET /api/shared/:token | Fetch a public snapshot without a session |

For an account workspace use the Hocuspocus name `workspace:<uuid>` and the
session token. For a live note use `live:<workspaceId>:<noteId>` and the
participant's session token. The server enforces read-only sync for viewers.
The legacy name is `workspace` and uses SYNC_KEY.

## Development

Use Node 24 and pnpm 12.28.0. Run `pnpm install --frozen-lockfile`,
`pnpm build`, then `pnpm start` with DATABASE_URL and SYNC_KEY exported.
HOST defaults to 127.0.0.1 and PORT to 1234. Startup creates missing tables.
GET /health checks database reachability.

`pnpm test` builds and runs tests. Set TEST_DATABASE_URL to a disposable
PostgreSQL database to include client authentication, replication and restart
testing. Each integration test creates and removes its own schema.

## GitHub Actions

Pushes and pull requests run the server suite against PostgreSQL 17,
then run the Notes browser tests for accounts, sharing and sync. The workflow
pins the public Notes checkout to a tested commit. Update that reference
when the client protocol or browser tests change.

The image job starts the production container and checks database health.
Successful pushes to main publish that image to
`ghcr.io/shayan15sa/raasta-cloud` with `latest` and `sha-<full commit>` tags.
Deploy a specific commit tag for reproducible releases. Publishing does
not restart existing installations. The local Compose files build from source.
