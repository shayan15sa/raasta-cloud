import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'

type User = { id: string; email: string }
type Workspace = { id: string; name: string }
type Credentials = User & { password_salt: Buffer; password_hash: Buffer }
type Expiry = { expires_at: Date }

const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const missingUserSalt = randomBytes(16)
const missingUserHash = Buffer.alloc(32)
const emailLocalPart = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
const emailDomainLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const emailPattern = new RegExp(
  `^${emailLocalPart}(?:\\.${emailLocalPart})*@${emailDomainLabel}(?:\\.${emailDomainLabel})*$`,
)

export class AccountError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'AccountError'
  }
}

export async function initAccounts(db: Pool) {
  await db.query(`CREATE TABLE IF NOT EXISTS cloud_users (
    id uuid PRIMARY KEY,
    email text UNIQUE NOT NULL,
    password_salt bytea NOT NULL,
    password_hash bytea NOT NULL
  );
  CREATE TABLE IF NOT EXISTS cloud_sessions (
    token_digest bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES cloud_users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '720 hours')
  );
  CREATE TABLE IF NOT EXISTS cloud_workspaces (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES cloud_users(id) ON DELETE CASCADE,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS cloud_sessions_user_idx ON cloud_sessions (user_id);
  CREATE INDEX IF NOT EXISTS cloud_workspaces_user_idx ON cloud_workspaces (user_id, created_at, id)`)
}

function normalizedEmail(email: string) {
  if (typeof email !== 'string' || email.length > 254)
    throw new AccountError(400, 'Enter a valid email address.')
  const normalized = email.trim().toLowerCase()
  if (!emailPattern.test(normalized) || normalized.indexOf('@') > 64)
    throw new AccountError(400, 'Enter a valid email address.')
  return normalized
}

function validatePassword(password: string) {
  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    password.length > 256 ||
    /[\uD800-\uDFFF]/u.test(password)
  ) {
    throw new AccountError(400, 'Password must be 8 to 128 characters.')
  }
  const length = [...password].length
  if (length < 8 || length > 128)
    throw new AccountError(400, 'Password must be 8 to 128 characters.')
}

function passwordHash(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, scryptOptions, (error, hash) => {
      if (error) reject(error)
      else resolve(hash)
    })
  })
}

function tokenDigest(token: string) {
  return createHash('sha256').update(token).digest()
}

function validToken(token: string) {
  return typeof token === 'string' && token.length === 43 && /^[A-Za-z0-9_-]+$/.test(token)
}

function validId(id: string) {
  return (
    typeof id === 'string' &&
    id.length === 36 &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
  )
}

export async function register(db: Pool, email: string, password: string) {
  email = normalizedEmail(email)
  validatePassword(password)
  const id = randomUUID()
  const salt = randomBytes(16)
  const hash = await passwordHash(password, salt)
  const token = randomBytes(32).toString('base64url')
  const { rows } = await db.query<Expiry>(
    `WITH new_user AS (
      INSERT INTO cloud_users (id, email, password_salt, password_hash)
      VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING RETURNING id
    )
    INSERT INTO cloud_sessions (token_digest, user_id)
    SELECT $5, id FROM new_user RETURNING expires_at`,
    [id, email, salt, hash, tokenDigest(token)],
  )
  if (!rows.length) throw new AccountError(409, 'An account already uses this email address.')
  return { token, user: { id, email }, expiresAt: rows[0].expires_at.toISOString() }
}

export async function login(db: Pool, email: string, password: string) {
  email = normalizedEmail(email)
  validatePassword(password)
  const result = await db.query<Credentials>(
    'SELECT id, email, password_salt, password_hash FROM cloud_users WHERE email = $1',
    [email],
  )
  const credentials = result.rows[0]
  const hash = await passwordHash(password, credentials?.password_salt ?? missingUserSalt)
  if (!timingSafeEqual(hash, credentials?.password_hash ?? missingUserHash) || !credentials)
    throw new AccountError(401, 'Invalid email or password.')

  const token = randomBytes(32).toString('base64url')
  const { rows } = await db.query<Expiry>(
    'INSERT INTO cloud_sessions (token_digest, user_id) VALUES ($1, $2) RETURNING expires_at',
    [tokenDigest(token), credentials.id],
  )
  return {
    token,
    user: { id: credentials.id, email: credentials.email },
    expiresAt: rows[0].expires_at.toISOString(),
  }
}

export async function session(db: Pool, token: string) {
  if (!validToken(token)) return null
  const { rows } = await db.query<User & Expiry>(
    `SELECT u.id, u.email, s.expires_at FROM cloud_sessions s
    JOIN cloud_users u ON u.id = s.user_id
    WHERE s.token_digest = $1 AND s.expires_at > now()`,
    [tokenDigest(token)],
  )
  if (!rows.length) return null
  const { id, email, expires_at } = rows[0]
  return { user: { id, email }, expiresAt: expires_at.toISOString() }
}

export async function logout(db: Pool, token: string) {
  if (validToken(token))
    await db.query('DELETE FROM cloud_sessions WHERE token_digest = $1', [tokenDigest(token)])
}

export async function listWorkspaces(db: Pool, userId: string) {
  if (!validId(userId)) throw new AccountError(400, 'Invalid user ID.')
  const { rows } = await db.query<Workspace>(
    'SELECT id, name FROM cloud_workspaces WHERE user_id = $1 ORDER BY created_at, id',
    [userId],
  )
  return rows
}

export async function createWorkspace(db: Pool, userId: string, name: string) {
  if (!validId(userId)) throw new AccountError(400, 'Invalid user ID.')
  if (typeof name !== 'string' || name.length > 240)
    throw new AccountError(400, 'Workspace name must be 1 to 120 characters.')
  name = name.trim()
  if (!name || [...name].length > 120)
    throw new AccountError(400, 'Workspace name must be 1 to 120 characters.')
  if (/[\u0000-\u001F\u007F-\u009F\uD800-\uDFFF]/u.test(name))
    throw new AccountError(400, 'Workspace name contains invalid characters.')
  const { rows } = await db.query<Workspace>(
    `INSERT INTO cloud_workspaces (id, user_id, name)
    SELECT $1, id, $3 FROM cloud_users WHERE id = $2 RETURNING id, name`,
    [randomUUID(), userId, name],
  )
  if (!rows.length) throw new AccountError(404, 'Account not found.')
  return rows[0]
}

export async function ownsWorkspace(db: Pool, userId: string, workspaceId: string) {
  if (!validId(userId) || !validId(workspaceId)) return false
  const { rows } = await db.query('SELECT 1 FROM cloud_workspaces WHERE user_id = $1 AND id = $2', [
    userId,
    workspaceId,
  ])
  return rows.length !== 0
}
