import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import {
  AccountError,
  createWorkspace,
  initAccounts,
  listWorkspaces,
  login,
  logout,
  ownsWorkspace,
  register,
  session,
} from '../dist/accounts.js'

const databaseTest = { skip: !process.env.TEST_DATABASE_URL, timeout: 15000 }

async function setup(t) {
  const schema = 'test_' + randomBytes(8).toString('hex')
  const db = new Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    max: 2,
    options: '-c search_path=' + schema,
  })
  t.after(async () => {
    try {
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
    } finally {
      await db.end()
    }
  })
  await db.query('CREATE SCHEMA ' + schema)
  await initAccounts(db)
  return db
}

function accountError(status, message) {
  return (error) =>
    error instanceof AccountError &&
    error.status === status &&
    (message === undefined || error.message === message)
}

test('rejects invalid credentials, identifiers, and workspace names before storage', async () => {
  for (const email of [null, '', 'broken', 'a@@example.test', 'a@-example.test', 'a'.repeat(255)]) {
    await assert.rejects(register(null, email, 'valid-password'), accountError(400))
    await assert.rejects(login(null, email, 'valid-password'), accountError(400))
  }
  for (const password of [null, 'short', 'x'.repeat(129), '🔒'.repeat(7), 'valid\uD800password']) {
    await assert.rejects(register(null, 'alice@example.test', password), accountError(400))
    await assert.rejects(login(null, 'alice@example.test', password), accountError(400))
  }
  for (const name of [null, '   ', 'x'.repeat(121), 'Project\u0000name']) {
    await assert.rejects(createWorkspace(null, randomUUID(), name), accountError(400))
  }
  await assert.rejects(listWorkspaces(null, 'invalid'), accountError(400))
  await assert.rejects(createWorkspace(null, 'invalid', 'Project'), accountError(400))
  assert.equal(await ownsWorkspace(null, randomUUID(), 'invalid'), false)
  assert.equal(await ownsWorkspace(null, 'invalid', randomUUID()), false)
  assert.equal(await session(null, 'invalid'), null)
  assert.equal(await session(null, 'x'.repeat(42) + '\n'), null)
  await logout(null, 'invalid')
})

test(
  'registers atomically and persists salted passwords and revocable sessions',
  databaseTest,
  async (t) => {
    const db = await setup(t)
    const password = '🔒'.repeat(8)
    const registrations = await Promise.allSettled([
      register(db, ' Alice+notes@Example.Test ', password),
      register(db, 'alice+notes@example.test', password),
    ])
    const success = registrations.find((result) => result.status === 'fulfilled')
    const duplicate = registrations.find((result) => result.status === 'rejected')
    assert.ok(success)
    assert.ok(duplicate)
    assert.ok(accountError(409)(duplicate.reason))

    const registered = success.value
    assert.equal(registered.user.email, 'alice+notes@example.test')
    assert.match(registered.token, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(new Date(registered.expiresAt).toISOString(), registered.expiresAt)
    assert.ok(Date.parse(registered.expiresAt) > Date.now())
    await initAccounts(db)
    assert.deepEqual(await session(db, registered.token), {
      user: registered.user,
      expiresAt: registered.expiresAt,
    })

    const { rows: storedSessions } = await db.query('SELECT * FROM cloud_sessions')
    const digest = createHash('sha256').update(registered.token).digest()
    assert.deepEqual(storedSessions, [
      {
        token_digest: digest,
        user_id: registered.user.id,
        expires_at: new Date(registered.expiresAt),
      },
    ])
    await assert.rejects(
      login(db, registered.user.email, 'wrong-password'),
      accountError(401, 'Invalid email or password.'),
    )
    await assert.rejects(
      login(db, 'unknown@example.test', password),
      accountError(401, 'Invalid email or password.'),
    )

    const loggedIn = await login(db, ' ALICE+NOTES@EXAMPLE.TEST ', password)
    assert.deepEqual(loggedIn.user, registered.user)
    assert.notEqual(loggedIn.token, registered.token)
    assert.deepEqual(await session(db, loggedIn.token), {
      user: loggedIn.user,
      expiresAt: loggedIn.expiresAt,
    })

    const bob = await register(db, 'bob@example.test', password)
    const { rows: users } = await db.query('SELECT password_salt, password_hash FROM cloud_users')
    assert.equal(users.length, 2)
    for (const user of users) {
      assert.equal(user.password_salt.length, 16)
      assert.equal(user.password_hash.length, 32)
      assert.notDeepEqual(user.password_hash, Buffer.from(password))
    }
    assert.notDeepEqual(users[0].password_salt, users[1].password_salt)
    assert.notDeepEqual(users[0].password_hash, users[1].password_hash)

    await db.query(
      "UPDATE cloud_sessions SET expires_at = now() - interval '1 second' WHERE token_digest = $1",
      [digest],
    )
    assert.equal(await session(db, registered.token), null)
    await logout(db, loggedIn.token)
    await logout(db, loggedIn.token)
    assert.equal(await session(db, loggedIn.token), null)
    assert.equal((await session(db, bob.token)).user.id, bob.user.id)
    assert.equal(await session(db, randomBytes(32).toString('base64url')), null)
  },
)

test('lists and checks ownership of private workspaces', databaseTest, async (t) => {
  const db = await setup(t)
  const [alice, bob] = await Promise.all([
    register(db, 'alice@example.test', 'x'.repeat(128)),
    register(db, 'bob@example.test', 'different-password'),
  ])
  assert.deepEqual(await listWorkspaces(db, alice.user.id), [])
  assert.deepEqual(await listWorkspaces(db, bob.user.id), [])

  const first = await createWorkspace(db, alice.user.id, '  یادداشت‌ها  ')
  const second = await createWorkspace(db, alice.user.id, '🔒'.repeat(120))
  const other = await createWorkspace(db, bob.user.id, first.name)
  assert.equal(first.name, 'یادداشت‌ها')
  assert.match(first.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
  assert.notEqual(other.id, first.id)
  assert.deepEqual(await listWorkspaces(db, alice.user.id), [first, second])
  assert.deepEqual(await listWorkspaces(db, bob.user.id), [other])
  assert.equal(await ownsWorkspace(db, alice.user.id, first.id), true)
  assert.equal(await ownsWorkspace(db, bob.user.id, first.id), false)
  assert.equal(await ownsWorkspace(db, alice.user.id, randomUUID()), false)
  await assert.rejects(createWorkspace(db, randomUUID(), 'Unknown owner'), accountError(404))
})
