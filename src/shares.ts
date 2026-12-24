import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'

type Share = { noteId: string; title: string; token: string; updatedAt: string }
type Snapshot = { title: string; content: string; updatedAt: string }
type ShareRow = Omit<Share, 'updatedAt'> & { updatedAt: Date }
type SnapshotRow = Omit<Snapshot, 'updatedAt'> & { updatedAt: Date }

export async function initShares(db: Pool) {
  await db.query(`CREATE TABLE IF NOT EXISTS cloud_shares (
    workspace_id uuid NOT NULL REFERENCES cloud_workspaces(id) ON DELETE CASCADE,
    note_id uuid NOT NULL,
    title text NOT NULL,
    content text NOT NULL,
    token text NOT NULL UNIQUE,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, note_id)
  )`)
}

export async function listShares(db: Pool, workspaceId: string): Promise<Share[]> {
  const { rows } = await db.query<ShareRow>(
    `SELECT note_id AS "noteId", title, token, updated_at AS "updatedAt"
     FROM cloud_shares WHERE workspace_id = $1 ORDER BY updated_at DESC, note_id`,
    [workspaceId],
  )
  return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }))
}

export async function publish(
  db: Pool,
  workspaceId: string,
  noteId: string,
  title: string,
  content: string,
): Promise<Share> {
  const {
    rows: [row],
  } = await db.query<ShareRow>(
    `INSERT INTO cloud_shares (workspace_id, note_id, title, content, token)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, note_id) DO UPDATE
     SET title = excluded.title, content = excluded.content, updated_at = clock_timestamp()
     RETURNING note_id AS "noteId", title, token, updated_at AS "updatedAt"`,
    [workspaceId, noteId, title, content, randomBytes(32).toString('base64url')],
  )
  return { ...row, updatedAt: row.updatedAt.toISOString() }
}

export async function revoke(db: Pool, workspaceId: string, noteId: string): Promise<void> {
  await db.query('DELETE FROM cloud_shares WHERE workspace_id = $1 AND note_id = $2', [
    workspaceId,
    noteId,
  ])
}

export async function readShare(db: Pool, token: string): Promise<Snapshot | null> {
  const {
    rows: [row],
  } = await db.query<SnapshotRow>(
    `SELECT title, content, updated_at AS "updatedAt" FROM cloud_shares WHERE token = $1`,
    [token],
  )
  return row ? { ...row, updatedAt: row.updatedAt.toISOString() } : null
}
