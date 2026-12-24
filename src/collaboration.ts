import type { Document, Hocuspocus } from '@hocuspocus/server'
import { simpleDiffString } from 'lib0/diff'
import type { Pool } from 'pg'
import * as Y from 'yjs'
import { AccountError } from './accounts.js'

export type Role = 'owner' | 'editor' | 'viewer'
export type Room = { workspaceId: string; noteId: string }
export const roomName = ({ workspaceId, noteId }: Room) => 'live:' + workspaceId + ':' + noteId

export async function initCollaboration(db: Pool) {
  await db.query(`CREATE TABLE IF NOT EXISTS cloud_collaborators (
    workspace_id uuid NOT NULL REFERENCES cloud_workspaces(id) ON DELETE CASCADE,
    note_id uuid NOT NULL,
    user_id uuid NOT NULL REFERENCES cloud_users(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('editor','viewer')),
    title text NOT NULL,
    PRIMARY KEY (workspace_id, note_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS collaborator_inbox ON cloud_collaborators(user_id)`)
}

export async function roomRole(db: Pool, room: Room, userId: string): Promise<Role | undefined> {
  const { rows } = await db.query(
    `SELECT CASE WHEN w.user_id = $3 THEN 'owner' ELSE c.role END AS role
      FROM cloud_workspaces w LEFT JOIN cloud_collaborators c
      ON w.id = c.workspace_id AND c.note_id = $2 AND c.user_id = $3
      WHERE w.id = $1`,
    [room.workspaceId, room.noteId, userId],
  )
  return rows[0]?.role ?? undefined
}

export async function sharedWithMe(db: Pool, userId: string) {
  const { rows } = await db.query(
    `SELECT c.workspace_id AS "workspaceId", c.note_id AS "noteId", c.title, c.role, u.email AS owner
     FROM cloud_collaborators c JOIN cloud_workspaces w ON w.id = c.workspace_id
     JOIN cloud_users u ON u.id = w.user_id WHERE c.user_id = $1 ORDER BY c.title,c.note_id`,
    [userId],
  )
  return rows
}

export async function collaborators(db: Pool, room: Room) {
  const { rows } = await db.query(
    `SELECT u.email, c.role FROM cloud_collaborators c JOIN cloud_users u ON u.id = c.user_id
      WHERE c.workspace_id = $1 AND c.note_id = $2 ORDER BY u.email`,
    [room.workspaceId, room.noteId],
  )
  return rows
}

// Only the workspace owner can reach this function via the HTTP API.
export async function setAccess(
  db: Pool,
  instance: Hocuspocus,
  room: Room,
  owner: string,
  email: string,
  role: string,
  invalidate: (name: string, userId?: string) => void,
) {
  if (!['editor', 'viewer', 'remove'].includes(role)) throw new AccountError(400, 'Invalid role.')
  const { rows } = await db.query('SELECT id FROM cloud_users WHERE email = $1', [
    email.trim().toLowerCase(),
  ])
  const user = rows[0]?.id
  if (!user) throw new AccountError(404, 'No account found for this email.')
  if (user === owner) throw new AccountError(400, 'You already own this note.')
  const args = [room.workspaceId, room.noteId, user]
  if (role === 'remove') {
    await db.query(
      'DELETE FROM cloud_collaborators WHERE workspace_id=$1 AND note_id=$2 AND user_id=$3',
      args,
    )
    invalidate(roomName(room), user)
    return
  }
  const link = await instance.openDirectConnection('workspace:' + room.workspaceId)
  try {
    const notes = link.document!.getMap<Y.Map<unknown>>('notes')
    const note = notes.get(room.noteId)
    if (!note) throw new AccountError(404, 'Note unavailable. Wait for sync and try again.')
    await db.query(
      `INSERT INTO cloud_collaborators(workspace_id,note_id,user_id,role,title)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (workspace_id,note_id,user_id)
       DO UPDATE SET role=excluded.role,title=excluded.title`,
      [...args, role, String(note.get('title'))],
    )
    invalidate(roomName(room), user)
    if (!notes.has(room.noteId)) {
      await db.query(
        'DELETE FROM cloud_collaborators WHERE workspace_id=$1 AND note_id=$2 AND user_id=$3',
        args,
      )
      throw new AccountError(404, 'Note unavailable. Wait for sync and try again.')
    }
  } finally {
    await link.disconnect()
  }
}

// A workspace Y.Doc includes private notes and history. Never send its updates
// to a guest. Project only the plain Markdown of this one note into the room.
// Both observers run synchronously, so the two texts agree between transactions.
function reconcile(target: Y.Text, value: string) {
  const { index, remove, insert } = simpleDiffString(target.toString(), value)
  if (remove) target.delete(index, remove)
  if (insert) target.insert(index, insert)
}

export async function attachRoom(instance: Hocuspocus, document: Document, room: Room) {
  const link = await instance.openDirectConnection('workspace:' + room.workspaceId)
  const workspace = link.document!
  const notes = workspace.getMap<Y.Map<unknown>>('notes')
  const note = notes.get(room.noteId)
  const original = note?.get('content')
  if (!note || !(original instanceof Y.Text)) {
    await link.disconnect()
    throw new Error('Note unavailable')
  }
  const text = document.getText('content')
  const fromOwner = () => {
    if (notes.get(room.noteId) !== note) return
    // CodeMirror counts each line break as one character, including for
    // imported Windows Markdown. Keep its indices aligned with Y.Text.
    document.transact(() => reconcile(text, original.toString().replace(/\r\n?/g, '\n')), workspace)
  }
  const fromRoom = (_: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === workspace || notes.get(room.noteId) !== note) return
    workspace.transact(() => {
      reconcile(original, text.toString())
      note.set('updatedAt', Date.now())
      note.set('revision', Number(note.get('revision')) + 1)
    }, document)
  }
  // Owner edits made while the room was asleep take precedence at load.
  fromOwner()
  text.observe(fromRoom)
  original.observe(fromOwner)
  document.once('destroy', () => {
    text.unobserve(fromRoom)
    original.unobserve(fromOwner)
    void link.disconnect().catch(() => console.error('Failed to release live workspace'))
  })
}
