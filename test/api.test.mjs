import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Pool } from 'pg'
import { createServer } from '../dist/server.js'

async function setup(t) {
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
  return { db, key, server, request, connect }
}

test(
  'account ownership covers sync, published snapshots and live logout',
  {
    skip: !process.env.TEST_DATABASE_URL,
    timeout: 20000,
  },
  async (t) => {
    const { db, key, server, request, connect } = await setup(t)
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
    const expiry = await new Promise((resolve) => remaining.on('close', resolve))
    assert.equal(expiry.event.reason, 'Session expired')
    await request('GET', 'workspaces', second, undefined, 401)
  },
)

async function eventually(predicate) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return
    await sleep(20)
  }
  assert.fail('Expected live update')
}

test(
  'live rooms isolate a single note, enforce viewer permissions and close on access changes',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 20000 },
  async (t) => {
    const { request, connect } = await setup(t)
    const password = 'local test account'
    const { token: owner } = await request('POST', 'register', null, {
      email: 'owner@example.test',
      password,
    })
    const email = 'reader@example.test'
    const { token: guest } = await request('POST', 'register', null, { email, password })
    const {
      workspace: { id },
    } = await request('POST', 'workspaces', owner, { name: 'Private' })
    const ws = await connect(owner, 'workspace:' + id)
    const notes = ws.document.getMap('notes')
    function create(body) {
      const key = randomUUID()
      const note = new Y.Map()
      note.set('title', new Y.Text('Story'))
      note.set('content', new Y.Text(body))
      note.set('revision', 0)
      note.set('tags', new Y.Map([['hidden', true]]))
      notes.set(key, note)
      return key
    }
    const note = create('سلام')
    const secret = create('Private note')
    const path = 'workspaces/' + id + '/notes/' + note + '/collaborators'
    const room = 'live:' + id + ':' + note
    await eventually(() => !ws.hasUnsyncedChanges)
    await assert.rejects(connect(guest, room), /Denied/)
    await request('PUT', path, guest, { email, role: 'editor' }, 404)
    await request('PUT', path, owner, { email, role: 'owner' }, 400)
    await request('PUT', path.replace(note, randomUUID()), owner, { email, role: 'editor' }, 404)
    await request('PUT', path, owner, { email, role: 'viewer' })
    const inbox = await request('GET', 'shared-with-me', guest)
    assert.deepEqual(inbox.notes, [
      {
        workspaceId: id,
        noteId: note,
        title: 'Story',
        role: 'viewer',
        owner: 'owner@example.test',
      },
    ])
    await assert.rejects(connect(guest, 'live:' + id + ':' + secret), /Denied/)
    await assert.rejects(connect(guest, 'workspace:' + id), /Denied/)
    notes.get(note).get('title').insert(5, ' revised')
    await eventually(
      async () =>
        (await request('GET', 'shared-with-me', guest)).notes[0].title === 'Story revised',
    )
    const viewer = await connect(guest, room)
    const host = await connect(owner, room)
    const content = host.document.getText('content')
    const source = notes.get(note).get('content')
    assert.equal(viewer.document.getText('content').toString(), 'سلام')
    assert.deepEqual([...viewer.document.share.keys()], ['content'])
    assert.equal(viewer.authorizedScope, 'readonly')
    viewer.document.getText('content').insert(0, 'DENIED')
    viewer.setAwarenessField('user', { name: 'owner', color: 'fake' })
    await eventually(
      () => host.awareness.getStates().get(viewer.document.clientID)?.user?.name === 'reader',
    )
    assert.equal(content.toString(), 'سلام')
    const change = new Promise((resolve) => viewer.on('close', resolve))
    await request('PUT', path, owner, { email, role: 'editor' })
    await change
    const editor = await connect(guest, room)
    const other = editor.document.getText('content')
    other.insert(other.length, ' world')
    content.insert(0, 'Hello ')
    await eventually(() =>
      [source, content, other].every((text) => text.toString() === 'Hello سلام world'),
    )
    source.insert(0, 'Owner ')
    await eventually(() => other.toString() === 'Owner Hello سلام world')
    const closed = new Promise((resolve) => editor.on('close', resolve))
    await request('PUT', path, owner, { email, role: 'remove' })
    await closed
    await assert.rejects(connect(guest, room), /Denied/)
    await request('PUT', path, owner, { email, role: 'editor' })
    const deleted = new Promise((resolve) => host.on('close', resolve))
    notes.delete(note)
    await deleted
    await eventually(async () => !(await request('GET', 'shared-with-me', guest)).notes.length)
  },
)

test(
  'reconnecting the same editor after room unload preserves owner changes exactly once',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 15000 },
  async (t) => {
    const { request, connect, server, db } = await setup(t)
    const { token } = await request('POST', 'register', null, {
      email: 'test@example.test',
      password: 'test-login',
    })
    const {
      workspace: { id },
    } = await request('POST', 'workspaces', token, { name: 'Personal' })
    const ws = await connect(token, 'workspace:' + id)
    const notes = ws.document.getMap('notes')
    const note = randomUUID()
    const name = 'live:' + id + ':' + note
    const body = new Y.Text('Start')
    notes.set(
      note,
      new Y.Map([
        ['content', body],
        ['title', new Y.Text('Title')],
        ['revision', 0],
      ]),
    )
    await eventually(() => !ws.hasUnsyncedChanges)
    const email = 'guest@example.test'
    const { token: guest } = await request('POST', 'register', null, {
      email,
      password: 'test-login',
    })
    await request('PUT', 'workspaces/' + id + '/notes/' + note + '/collaborators', token, {
      email,
      role: 'editor',
    })
    const editor = await connect(guest, name)
    const content = editor.document.getText('content')
    assert.equal(content.toString(), 'Start')
    editor.disconnect()
    await eventually(() => !server.hocuspocus.documents.has(name))
    body.insert(5, ' once')
    await eventually(() => !ws.hasUnsyncedChanges)
    const synced = new Promise((resolve) => editor.on('synced', resolve))
    await editor.connect()
    await synced
    await eventually(() => !editor.hasUnsyncedChanges)
    assert.equal(content.toString(), 'Start once')
    content.insert(0, 'Test ')
    await eventually(() => body.toString() === 'Test Start once')
    editor.disconnect()
    ws.disconnect()
    const unloaded = () =>
      !server.hocuspocus.documents.has(name) && !server.hocuspocus.documents.has('workspace:' + id)
    await eventually(unloaded)
    const solo = await connect(guest, name)
    const draft = solo.document.getText('content')
    assert.equal(draft.toString(), 'Test Start once')
    draft.insert(draft.length, '!')
    await eventually(() => !solo.hasUnsyncedChanges)
    solo.disconnect()
    await eventually(unloaded)
    const restored = await connect(token, 'workspace:' + id)
    const reloaded = restored.document.getMap('notes')
    assert.equal(reloaded.get(note).get('content').toString(), 'Test Start once!')
    await connect(guest, name)
    reloaded.delete(note)
    await eventually(() => !server.hocuspocus.documents.has(name))
    await eventually(
      async () =>
        (await db.query('SELECT 1 FROM raasta_workspaces WHERE name=$1', [name])).rowCount === 0,
    )
  },
)
