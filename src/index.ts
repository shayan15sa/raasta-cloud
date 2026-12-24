import { Pool } from 'pg'
import { createServer } from './server.js'

const { DATABASE_URL, SYNC_KEY, PORT = '1234', HOST = '127.0.0.1' } = process.env
if (!DATABASE_URL || !SYNC_KEY) throw new Error('Set DATABASE_URL and SYNC_KEY.')

const db = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 })
db.on('error', (error) => console.error('PostgreSQL connection error', error.message))
const server = await createServer(db, SYNC_KEY, Number(PORT), HOST)
await server.listen()
console.log('Raasta Cloud listening on', HOST, server.address.port)

async function shutdown() {
  await server.destroy()
  await db.end()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
