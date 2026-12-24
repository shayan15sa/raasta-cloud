import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Pool } from 'pg'
import { createServer } from '../dist/server.js'

test(
  'account ownership covers sync, published snapshots and live logout',
  {
    skip: !process.env.TEST_DATABASE_URL,
    timeout: 20000,
  },
  async (t) => {
    const schema = 'api_' + randomBytes(8).toString('hex')
    const db = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: '-c search_path=' + schema,
    })
    await db.query('CREATE SCHEMA ' + schema)
    const key = randomBytes(32).toString('hex')
    const server = await createServer(db, key, 0, '127.0.0.1')
    const clients = []
    t.after(async () => {
      for (const client of clients) {
        client.destroy()
        client.document.destroy()
      }
      await server.destroy()
      await db.query('DROP SCHEMA ' + schema + ' CASCADE')
      await db.end()
    })
    await server.listen()
    async function request(method, path, token, body, expected = 200) {
      const headers = { 'content-type': 'application/json' }
      if (token) headers.authorization = 'Bearer ' + token
      const response = await fetch(server.httpURL + '/api/' + path, {
        method,
        headers,
        body: JSON.stringify(body),
      })
      assert.equal(response.status, expected, method + ' ' + path)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      return response.json()
    }
    function connect(token, name) {
      return new Promise((resolve, reject) => {
        const client = new HocuspocusProvider({
          name,
          url: server.webSocketURL,
          token,
          onSynced: () => resolve(client),
          onAuthenticationFailed() {
            client.disconnect()
            reject(new Error('Denied'))
          },
        })
        clients.push(client)
      })
    }
    const blocked = await fetch(server.httpURL + '/api/register', {
      method: 'OPTIONS',
      headers: { Origin: 'https://unrelated.example.test' },
    })
    assert.equal(blocked.status, 403)
    const credentials = { email: 'owner@example.test', password: 'a local test password' }
    const { token } = await request('POST', 'register', null, credentials)
    const { token: other } = await request('POST', 'register', null, {
      ...credentials,
      email: 'b@example.test',
    })
    const { token: second } = await request('POST', 'login', null, credentials)
    await request('GET', 'workspaces', key, undefined, 401)
    const { workspace } = await request('POST', 'workspaces', token, { name: 'کار' })
    assert.deepEqual((await request('GET', 'workspaces', second)).workspaces, [workspace])
    assert.deepEqual((await request('GET', 'workspaces', other)).workspaces, [])
    const name = 'workspace:' + workspace.id
    await assert.rejects(connect(other, name), /Denied/)
    await assert.rejects(connect(key, name), /Denied/)
    await assert.rejects(connect(token, 'workspace'), /Denied/)
    const client = await connect(token, name)
    const shares = 'workspaces/' + workspace.id + '/shares'
    const note = shares + '/' + randomUUID()
    const draft = { title: 'Public', content: 'سلام', private: 'ignored' }
    await request('GET', shares, other, undefined, 404)
    await request('PUT', note, other, draft, 404)
    await request('PUT', note, token, { title: 0 }, 400)
    const { share } = await request('PUT', note, token, draft)
    assert.deepEqual((await request('GET', shares, token)).shares, [share])
    const publicUrl = 'shared/' + share.token
    assert.deepEqual(await request('GET', publicUrl), {
      title: draft.title,
      content: draft.content,
      updatedAt: share.updatedAt,
    })
    await request('DELETE', note, other, undefined, 404)
    await request('PUT', note, second, { ...draft, content: 'Updated' })
    assert.equal((await request('GET', publicUrl)).content, 'Updated')
    await request('DELETE', note, token)
    await request('GET', publicUrl, null, undefined, 404)
    assert.notEqual((await request('PUT', note, token, draft)).share.token, share.token)
    const closed = new Promise((resolve) => client.on('close', resolve))
    await request('POST', 'logout', token)
    await closed
    await request('GET', 'workspaces', token, undefined, 401)
    await assert.rejects(connect(token, name), /Denied/)
    // Shorten the second session before connection to exercise live expiry.
    await db.query(
      "UPDATE cloud_sessions SET expires_at = now() + interval '1 second' WHERE token_digest = $1",
      [createHash('sha256').update(second).digest()],
    )
    const remaining = await connect(second, name)
    const expiry = await new Promise(resolve => remaining.on('close', resolve))
    assert.equal(expiry.event.reason, 'Session expired')
    await request('GET', 'workspaces', second, undefined, 401)
  },
)
