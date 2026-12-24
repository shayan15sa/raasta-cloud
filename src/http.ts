import type { Hocuspocus } from '@hocuspocus/server'
import { collaborators, sharedWithMe, setAccess } from './collaboration.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import {
  AccountError,
  register,
  login,
  logout,
  session,
  listWorkspaces,
  createWorkspace,
  ownsWorkspace,
} from './accounts.js'
import { listShares, publish, revoke, readShare } from './shares.js'

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

async function json(req: IncomingMessage, limit = 4096) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json')
    throw new RequestError(415, 'Expected JSON.')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) {
      req.resume()
      throw new RequestError(413, 'Request too large.')
    }
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString())
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, unknown>
  } catch {
    /* invalid JSON */
  }
  throw new RequestError(400, 'Invalid JSON body.')
}

function field(data: Record<string, unknown>, key: string, limit: number) {
  const value = data[key]
  if (typeof value !== 'string' || value.length > limit || value.includes('\0'))
    throw new RequestError(400, 'Invalid ' + key + '.')
  return value
}

export function httpHandler(
  db: Pool,
  disconnect: (token: string) => void,
  invalidate: (name: string, userId?: string) => void,
  instance: () => Hocuspocus,
) {
  // Single-process guard on expensive password work. Use the actual peer,
  // never a forwarding header supplied by an untrusted client.
  const origins = new Set(
    (process.env.NOTES_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  const attempts = new Map<string, number>()
  let resetAt = 0
  function limitAuth(ip: string) {
    if (Date.now() >= resetAt) {
      attempts.clear()
      resetAt = Date.now() + 60_000
    }
    const count = attempts.get(ip) ?? 0
    if (count >= 20) throw new RequestError(429, 'Too many attempts. Try again in a minute.')
    attempts.set(ip, count + 1)
  }

  async function route(req: IncomingMessage) {
    const path = req.url ?? ''
    const method = req.method
    if (method === 'POST' && (path === '/api/register' || path === '/api/login')) {
      limitAuth(req.socket.remoteAddress ?? '')
      const body = await json(req)
      const action = path === '/api/register' ? register : login
      return action(db, field(body, 'email', 254), field(body, 'password', 256))
    }
    const shared = /^\/api\/shared\/([a-zA-Z0-9_-]{32,128})$/.exec(path)
    if (method === 'GET' && shared) {
      const snapshot = await readShare(db, shared[1])
      if (!snapshot) throw new RequestError(404, 'Share unavailable.')
      return snapshot
    }

    const token = /^Bearer ([^\s]{1,512})$/.exec(req.headers.authorization ?? '')?.[1]
    const auth = token && (await session(db, token))
    if (!token || !auth) throw new RequestError(401, 'Please log in again.')
    if (method === 'POST' && path === '/api/logout') {
      await logout(db, token)
      disconnect(token)
      return { ok: true }
    }
    const owner = auth.user.id
    if (path === '/api/workspaces') {
      if (method === 'GET') return { workspaces: await listWorkspaces(db, owner) }
      if (method === 'POST') {
        const name = field(await json(req), 'name', 240)
        return { workspace: await createWorkspace(db, owner, name) }
      }
    }

    if (method === 'GET' && path === '/api/shared-with-me')
      return { notes: await sharedWithMe(db, owner) }

    const access = /^\/api\/workspaces\/([^/]+)\/notes\/([^/]+)\/collaborators$/.exec(path)
    if (
      access &&
      uuid.test(access[1]) &&
      uuid.test(access[2]) &&
      (await ownsWorkspace(db, owner, access[1]))
    ) {
      const room = { workspaceId: access[1], noteId: access[2] }
      if (method === 'PUT') {
        const data = await json(req)
        await setAccess(
          db,
          instance(),
          room,
          owner,
          field(data, 'email', 254),
          field(data, 'role', 10),
          invalidate,
        )
      }
      if (method === 'GET' || method === 'PUT')
        return { collaborators: await collaborators(db, room) }
    }

    const match = /^\/api\/workspaces\/([^/]+)\/shares(?:\/([^/]+))?$/.exec(path)
    if (match && uuid.test(match[1]) && (await ownsWorkspace(db, owner, match[1]))) {
      const [, workspaceId, noteId] = match
      if (method === 'GET' && !noteId) return { shares: await listShares(db, workspaceId) }
      if (noteId && uuid.test(noteId)) {
        if (method === 'PUT') {
          const body = await json(req, 2 * 1024 * 1024)
          const title = field(body, 'title', 1024)
          const content = field(body, 'content', 1_000_000)
          return { share: await publish(db, workspaceId, noteId, title, content) }
        }
        if (method === 'DELETE') {
          await revoke(db, workspaceId, noteId)
          return { ok: true }
        }
      }
    }
    throw new RequestError(404, 'Not found.')
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.url === '/health' && req.method === 'GET') {
      try {
        await db.query('SELECT 1')
        res.writeHead(200).end('ok')
      } catch {
        res.writeHead(503).end('unavailable')
      }
      return
    }
    if (!req.url?.startsWith('/api/')) {
      res.writeHead(404).end()
      return
    }
    // Public snapshots use a capability link. Restrict browser access to
    // the account endpoints to local Notes or configured deployments.
    const origin = req.headers.origin
    res.setHeader('Vary', 'Origin')
    if (req.url.startsWith('/api/shared/')) {
      res.setHeader('Access-Control-Allow-Origin', '*')
    } else if (origin) {
      const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)
      if (!(origins.size ? origins.has(origin) : local)) {
        res.writeHead(403).end()
        return
      }
      res.setHeader('Access-Control-Allow-Origin', origin)
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE')
      res.writeHead(204).end()
      return
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    try {
      res.end(JSON.stringify(await route(req)))
    } catch (e) {
      if (e instanceof AccountError || e instanceof RequestError) {
        res.writeHead(e.status).end(JSON.stringify({ error: e.message }))
      } else {
        console.error('Cloud API operation failed', e instanceof Error ? e.name : 'unknown')
        res.writeHead(500).end(JSON.stringify({ error: 'Cloud request failed.' }))
      }
    }
  }
}
