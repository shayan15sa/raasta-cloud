import { createHash, timingSafeEqual } from 'node:crypto'
import { Server } from '@hocuspocus/server'
import type { Pool } from 'pg'
import * as Y from 'yjs'
import { initAccounts, session, ownsWorkspace } from './accounts.js'
import { initShares } from './shares.js'
import { initCollaboration, attachRoom, roomRole, roomName, type Role } from './collaboration.js'
import { httpHandler, uuid } from './http.js'

type Grant = {
  name: string
  userId?: string
  display?: string
  role?: Role
  digest: string
  expires: number
  disconnect?: (reason: string) => void
}
type Context = { grant?: Grant }
const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex')

// Only forward relative positions in the shared Markdown text. Discard
// extra fields, including any client-supplied identity or presentation.
function liveCursor(cursor: unknown) {
  function position(value: unknown) {
    if (!value || typeof value !== 'object') return
    const { tname, item, assoc } = value as Y.RelativePosition
    if (tname !== 'content' || (assoc !== 0 && assoc !== -1)) return
    if (item == null) return { tname, item: null, assoc }
    const { client, clock } = item
    if (!Number.isSafeInteger(client) || !Number.isSafeInteger(clock) || client < 0 || clock < 0)
      return
    return { tname, item: { client, clock }, assoc }
  }
  if (!cursor || typeof cursor !== 'object' || !('anchor' in cursor) || !('head' in cursor))
    return null
  const anchor = position(cursor.anchor)
  const head = position(cursor.head)
  return anchor && head ? { anchor, head } : null
}

// A single Hocuspocus process owns all workspaces. Multiple writers would
// need coordination before they could safely replace the stored state.
export async function createServer(db: Pool, key: string, port: number, address: string) {
  if (!key || key.trim() !== key || key.length < 32)
    throw new Error('Set SYNC_KEY to a random secret of at least 32 characters.')
  const secret = Buffer.from(key)
  await db.query(`CREATE TABLE IF NOT EXISTS raasta_workspaces (
    name text PRIMARY KEY,
    state bytea NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`)

  await initAccounts(db)
  await initShares(db)
  await initCollaboration(db)
  // Include handshakes in progress so a logout cannot race a pending DB read.
  const grants = new Set<Grant>()
  const removed = new WeakSet<Y.Doc>()
  function invalidate(name: string, userId?: string) {
    for (const grant of grants) {
      if (grant.name !== name || (userId && grant.userId !== userId)) continue
      grant.expires = 0
      grant.disconnect?.('Access changed')
    }
  }
  const handle = httpHandler(
    db,
    (token) => {
      const digest = fingerprint(token)
      for (const grant of grants) {
        if (grant.digest !== digest) continue
        grant.expires = 0
        grant.disconnect?.('Session expired')
      }
    },
    invalidate,
    () => server.hocuspocus,
  )

  const server: Server<Context> = new Server<Context>({
    port,
    address,
    quiet: true,
    stopOnSignals: false,
    debounce: 250,
    maxDebounce: 2000,
    websocketOptions: { maxPayload: 16 * 1024 * 1024 },
    async onAuthenticate({ token, documentName, connectionConfig }) {
      if (documentName === 'workspace') {
        const provided = Buffer.from(token ?? '')
        if (secret.length === provided.length && timingSafeEqual(secret, provided)) return
        throw new Error('Access denied')
      }

      if (!token || token.length !== 43) throw new Error('Access denied')
      const [kind, workspaceId, noteId] = documentName.split(':')
      const live =
        kind === 'live' && uuid.test(noteId) && documentName === roomName({ workspaceId, noteId })
      if (!uuid.test(workspaceId) || (!live && documentName !== 'workspace:' + workspaceId))
        throw new Error('Access denied')
      const grant: Grant = {
        name: documentName,
        digest: fingerprint(token),
        expires: Date.now() + 30_000,
      }
      grants.add(grant)
      try {
        const auth = await session(db, token)
        if (!auth) throw new Error('Access denied')
        grant.userId = auth.user.id
        if (live) {
          grant.role = await roomRole(db, { workspaceId, noteId }, auth.user.id)
          if (!grant.role) throw new Error('Access denied')
          connectionConfig.readOnly = grant.role === 'viewer'
          grant.display = auth.user.email.split('@')[0]
        } else if (!(await ownsWorkspace(db, auth.user.id, workspaceId))) {
          throw new Error('Access denied')
        }
        if (grant.expires <= Date.now()) throw new Error('Access denied')
        grant.expires = Date.parse(auth.expiresAt)
        // A client can disappear before Hocuspocus calls connected().
        setTimeout(() => {
          if (!grant.disconnect) grants.delete(grant)
        }, 30_000).unref()
        return { grant }
      } catch (error) {
        grants.delete(grant)
        throw error
      }
    },
    async connected({ connection, context: { grant } }) {
      if (!grant) return
      grant.disconnect = (reason) => connection.close({ code: 4401, reason })
      let timer: NodeJS.Timeout
      const expire = () => {
        const remaining = grant.expires - Date.now()
        if (remaining <= 0 || !grants.has(grant)) return grant.disconnect?.('Session expired')
        // Node timers have a signed 32-bit delay limit.
        timer = setTimeout(expire, Math.min(remaining, 2_000_000_000)).unref()
      }
      connection.onClose(() => {
        clearTimeout(timer)
        grants.delete(grant)
      })
      expire()
    },
    async beforeHandleMessage({ context: { grant } }) {
      if (grant && (grant.expires <= Date.now() || !grants.has(grant)))
        throw new Error('Session expired')
    },
    async beforeHandleAwareness({ context, states, removedClients, document, connection }) {
      const grant = context?.grant
      if (!grant?.role || !connection) return
      // Only the authenticated identity can set a label and its color. A
      // connection can only change its own cursor, never a peer's.
      const mine = document.getClients(connection)
      for (const id of removedClients) if (!mine.has(id)) removedClients.delete(id)
      const colors = ['#00796b', '#b45309', '#1d4ed8', '#be185d', '#7c3aed', '#047857']
      let claimed = mine.size > 0
      for (const [id, state] of states) {
        if (!mine.has(id) && (claimed || document.awareness.getStates().has(id))) {
          states.delete(id)
          continue
        }
        claimed = true
        const color = colors[(id >>> 0) % colors.length]
        states.set(id, {
          user: { name: grant.display, role: grant.role, color },
          cursor: liveCursor(state?.cursor),
        })
      }
    },
    async onLoadDocument({ documentName, document }) {
      const result = await db.query('SELECT state FROM raasta_workspaces WHERE name = $1', [
        documentName,
      ])
      if (result.rows.length) Y.applyUpdate(document, result.rows[0].state)
    },
    // Seed after load so Hocuspocus persists the initial Yjs identifiers.
    // Recreating those identifiers would duplicate text on reconnect.
    async afterLoadDocument({ documentName, document, instance }) {
      const [kind, workspaceId, noteId] = documentName.split(':')
      if (kind === 'live') {
        await attachRoom(instance, document, { workspaceId, noteId })
      } else if (kind === 'workspace' && workspaceId) {
        const notes = document.getMap<Y.Map<unknown>>('notes')
        notes.observeDeep((events) => {
          for (const event of events) {
            if (event.target === notes) {
              for (const [id, change] of event.changes.keys) {
                if (change.action !== 'delete' || !uuid.test(id)) continue
                const name = roomName({ workspaceId, noteId: id })
                const room = instance.documents.get(name)
                if (room) removed.add(room)
                invalidate(name)
                void db
                  .query(
                    `WITH revoked AS (
                  DELETE FROM cloud_collaborators WHERE workspace_id=$1 AND note_id=$2
                ) DELETE FROM raasta_workspaces WHERE name=$3`,
                    [workspaceId, id, name],
                  )
                  .catch(() => console.error('Could not remove live data for a deleted note'))
              }
            } else if (event.path.length === 2 && event.path[1] === 'title') {
              const id = String(event.path[0])
              if (uuid.test(id))
                void db
                  .query(
                    'UPDATE cloud_collaborators SET title=$3 WHERE workspace_id=$1 AND note_id=$2',
                    [workspaceId, id, String(event.target)],
                  )
                  .catch(() => console.error('Could not refresh shared note title'))
            }
          }
        })
      }
    },
    async onStoreDocument({ documentName, document }) {
      if (removed.has(document)) return
      await db.query(
        `INSERT INTO raasta_workspaces (name, state) VALUES ($1, $2)
        ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()`,
        [documentName, Buffer.from(Y.encodeStateAsUpdate(document))],
      )
      // A deletion can race an earlier store already writing to PostgreSQL.
      if (removed.has(document))
        await db.query('DELETE FROM raasta_workspaces WHERE name=$1', [documentName])
    },
    async onRequest({ request, response }) {
      await handle(request, response)
      // Hocuspocus uses an empty rejection to skip its default HTTP handler.
      throw null
    },
  })
  return server
}
