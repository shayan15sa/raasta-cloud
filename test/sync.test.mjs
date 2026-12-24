import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Pool } from 'pg'
import { createServer } from '../dist/server.js'

test('rejects missing or short keys before touching storage', async () => {
  await assert.rejects(createServer(null, '', 0, '127.0.0.1'), /SYNC_KEY/)
  await assert.rejects(createServer(null, 'short', 0, '127.0.0.1'), /SYNC_KEY/)
})

test(
  'authenticated peers sync and survive a restart',
  {
    skip: !process.env.TEST_DATABASE_URL,
    timeout: 15000,
  },
  async (t) => {
    const schema = 'test_' + randomBytes(8).toString('hex')
    const db = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      max: 1,
      options: '-c search_path=' + schema,
    })
    const key = randomBytes(32).toString('hex')
    const clients = []
    let server
    async function stop() {
      for (const client of clients.splice(0)) {
        client.destroy()
        client.document.destroy()
      }
      await server?.destroy()
    }
    t.after(async () => {
      await stop()
      await db.query('DROP SCHEMA ' + schema + ' CASCADE')
      await db.end()
    })
    await db.query('CREATE SCHEMA ' + schema)
    async function start() {
      server = await createServer(db, key, 0, '127.0.0.1')
      await server.listen()
      assert.equal((await fetch(server.httpURL + '/health')).status, 200)
    }
    function connect(token, name = 'workspace') {
      return new Promise((resolve, reject) => {
        const client = new HocuspocusProvider({
          name,
          url: server.webSocketURL,
          token,
          onSynced: () => resolve(client.document.getText('body')),
          onAuthenticationFailed: () => reject(new Error('Denied')),
        })
        clients.push(client)
      })
    }
    await start()
    await assert.rejects(connect('x'.repeat(64)), /Denied/)
    await assert.rejects(connect(key, 'other'), /Denied/)
    const a = await connect(key)
    const b = await connect(key)
    a.insert(0, 'سلام')
    for (let i = 0; i < 100 && !b.length; i++) await sleep(20)
    assert.equal(b.toString(), 'سلام')
    await stop()
    await start()
    assert.equal((await connect(key)).toString(), 'سلام')
  },
)
