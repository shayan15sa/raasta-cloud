# Raasta Cloud

Self-hosted TypeScript sync service for the cloud workspace in Raasta Notes.
One server supports multiple accounts, private workspaces, live note
sharing and revocable read-only snapshots. Hocuspocus handles WebSockets, Yjs merges edits and
PostgreSQL stores user records, sessions, workspaces and published copies.

## Run locally with Docker

If both repositories are already checked out and `raasta-cloud/.env` exists,
go straight to [Start the services](#3-start-the-services). Keep the existing
`.env` and database volume.

### 1. Get the code

Install Git, Docker with Compose and Buildx, OpenSSL and curl. These commands
use a POSIX shell and a GitHub SSH key with access to the private Cloud repo.
If Docker reports a socket permission error, prefix the `docker` commands
with `sudo`.

Run these commands from the directory where you want the two repositories.
Skip the second clone for a server-only installation.

```sh
git clone git@github.com:shayan15sa/raasta-cloud.git
git clone --branch feat/cloud-sync https://github.com/shayan15sa/raasta-notes.git
cd raasta-cloud
```

The combined Compose setup builds Notes from `../raasta-notes`. Cloud
support is on `feat/cloud-sync`. No merge is needed. If you already have
Notes, check the selected branch with `git -C ../raasta-notes branch --show-current`.

### 2. Create secrets once

For a fresh installation, run this inside `raasta-cloud`. It refuses to
overwrite an existing `.env`.

```sh
(
  set -eC
  umask 077
  key=$(openssl rand -hex 32)
  password=$(openssl rand -hex 24)
  printf 'SYNC_KEY=%s\nPOSTGRES_PASSWORD=%s\n' "$key" "$password" > .env
)
```

Keep a private backup of `.env`. The server requires `SYNC_KEY` for the
legacy shared workspace. Account users sign in with email and password.
Compose uses `POSTGRES_PASSWORD` to build the database URL. Changing it
in `.env` alone will not change the password in an existing database.

### 3. Start the services

Run the following from `raasta-cloud` for **Cloud, PostgreSQL and Notes**.

```sh
docker compose -f compose.yaml -f compose.notes.yaml up -d --build --wait
docker compose -f compose.yaml -f compose.notes.yaml ps
```

For **Cloud and PostgreSQL only**, use this command instead.

```sh
docker compose up -d --build --wait
```

In either setup, check that Cloud can reach PostgreSQL. Expect `ok`.

```sh
curl -fsS --retry 5 --retry-connrefused --retry-delay 1 http://127.0.0.1:1234/health
```

| Service | Local address |
| --- | --- |
| Notes web app | [http://localhost:8080](http://localhost:8080) |
| Cloud API | `http://localhost:1234/api/` |
| Sync server to enter in Notes | `ws://localhost:1234` |
| PostgreSQL | `db:5432` inside Compose only |

### 4. Verify account sync

1. Open [Notes](http://localhost:8080) and choose **Workspaces → Cloud account → Create account**.
2. Keep `ws://localhost:1234`, register, create a workspace and open it.
3. Create a note in that workspace. In a separate browser profile, sign in
   to the same account and open the same workspace. Edit the note in one
   window and check that the other updates.
4. To test read-only sharing, register a second account on the same server.
   In the owner's note choose **Share notes**, enter the second account's
   email and click **Invite**. The recipient opens **Workspaces → Cloud account → Shared with me**.

Notes opens in **Browser** after reload. Select the cloud workspace again
to see its notes. Browser and local folder notes stay separate.

For the legacy workspace, choose **Workspaces → Open cloud workspace** and
enter the server URL and original `SYNC_KEY`. To move notes into an account
workspace, export the Markdown and import it into the destination.

### Logs, updates and shutdown

From `raasta-cloud`, use the same Compose files you started with. For the
server-only setup, omit both `-f` arguments.

```sh
# Follow server and database logs. Ctrl+C stops following the logs.
docker compose -f compose.yaml -f compose.notes.yaml logs -f --tail=100 cloud db

# Rebuild after updating the source or changing .env.
docker compose -f compose.yaml -f compose.notes.yaml up -d --build --wait

# Remove containers and keep the PostgreSQL data volume.
docker compose -f compose.yaml -f compose.notes.yaml down
```

**Do not add `-v` to `down` unless you intend to delete the database.**
Back up PostgreSQL separately. Sync propagates deletions.

### Connect another device

The default ports are bound to the laptop's loopback interface. On a phone,
`localhost` points to the phone. For a private deployment across devices,
use a reverse proxy on the Docker host with TLS and hostnames reachable by
both devices. Replace these examples with your own hostnames.

1. Proxy `https://notes.example.com` to `http://127.0.0.1:8080`.
2. Proxy `https://cloud.example.com` to `http://127.0.0.1:1234`. Forward
   HTTP requests and WebSocket upgrades, including upgrades at `/`.
3. Set `NOTES_ORIGINS=https://notes.example.com` in `.env` and rerun the
   combined `up` command. This replaces the default localhost allowlist.
   To keep local browser access, append `,http://localhost:8080`.
4. Check `https://cloud.example.com/health`, open `https://notes.example.com`
   on both devices and enter `wss://cloud.example.com` as the sync server.

Keep PostgreSQL internal. Registration is open to anyone who can reach Cloud.

## Access model and limits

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
