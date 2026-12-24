import { timingSafeEqual } from 'node:crypto'
import { Server } from '@hocuspocus/server'
import type { Pool } from 'pg'
import * as Y from 'yjs'

// A single Hocuspocus process owns this workspace. Multiple writers would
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

  return new Server({
    port,
    address,
    quiet: true,
    stopOnSignals: false,
    debounce: 250,
    maxDebounce: 2000,
    websocketOptions: { maxPayload: 16 * 1024 * 1024 },
    async onAuthenticate({ token, documentName }) {
      const provided = Buffer.from(token ?? '')
      if (
        documentName !== 'workspace' ||
        secret.length !== provided.length ||
        !timingSafeEqual(secret, provided)
      ) {
        throw new Error('Access denied')
      }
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
      if (request.url === '/health' && request.method === 'GET') {
        try {
          await db.query('SELECT 1')
          response.writeHead(200).end('ok')
        } catch {
          response.writeHead(503).end('unavailable')
        }
      } else {
        response.writeHead(404).end()
      }
      // Hocuspocus uses an empty rejection to skip its default HTTP handler.
      throw null
    },
  })
}
