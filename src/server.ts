import { createHash, timingSafeEqual } from 'node:crypto'
import { Server } from '@hocuspocus/server'
import type { Pool } from 'pg'
import * as Y from 'yjs'
import { initAccounts, session, ownsWorkspace } from './accounts.js'
import { initShares } from './shares.js'
import { httpHandler, uuid } from './http.js'

type Grant = { digest: string; expires: number; disconnect?: () => void }
type Context = { grant?: Grant }
const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex')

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
  // Include handshakes in progress so a logout cannot race a pending DB read.
  const grants = new Set<Grant>()
  const handle = httpHandler(db, (token) => {
    const digest = fingerprint(token)
    for (const grant of grants) {
      if (grant.digest !== digest) continue
      grant.expires = 0
      grant.disconnect?.()
    }
  })

  return new Server<Context>({
    port,
    address,
    quiet: true,
    stopOnSignals: false,
    debounce: 250,
    maxDebounce: 2000,
    websocketOptions: { maxPayload: 16 * 1024 * 1024 },
    async onAuthenticate({ token, documentName }) {
      if (documentName === 'workspace') {
        const provided = Buffer.from(token ?? '')
        if (secret.length === provided.length && timingSafeEqual(secret, provided)) return
        throw new Error('Access denied')
      }

      if (!token || token.length !== 43) throw new Error('Access denied')
      const id = documentName.slice('workspace:'.length)
      if (!documentName.startsWith('workspace:') || !uuid.test(id)) throw new Error('Access denied')
      const grant: Grant = { digest: fingerprint(token), expires: Date.now() + 30_000 }
      grants.add(grant)
      try {
        const auth = await session(db, token)
        if (!auth || !(await ownsWorkspace(db, auth.user.id, id)) || grant.expires <= Date.now())
          throw new Error('Access denied')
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
      grant.disconnect = () => connection.close({ code: 4401, reason: 'Session expired' })
      let timer: NodeJS.Timeout
      const expire = () => {
        const remaining = grant.expires - Date.now()
        if (remaining <= 0 || !grants.has(grant)) return grant.disconnect?.()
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
    async onLoadDocument({ documentName, document }) {
      const result = await db.query('SELECT state FROM raasta_workspaces WHERE name = $1', [
        documentName,
      ])
      if (result.rows.length) Y.applyUpdate(document, result.rows[0].state)
    },
    async onStoreDocument({ documentName, document }) {
      await db.query(
        `INSERT INTO raasta_workspaces (name, state) VALUES ($1, $2)
        ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()`,
        [documentName, Buffer.from(Y.encodeStateAsUpdate(document))],
      )
    },
    async onRequest({ request, response }) {
      await handle(request, response)
      // Hocuspocus uses an empty rejection to skip its default HTTP handler.
      throw null
    },
  })
}
