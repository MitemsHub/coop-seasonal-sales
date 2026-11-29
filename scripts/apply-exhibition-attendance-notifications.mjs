// Applies migrations/add-exhibition-attendance-notifications-messages.sql.
// Run: node scripts/apply-exhibition-attendance-notifications.mjs
import fs from 'fs'
import pg from 'pg'

const env = fs.readFileSync('.env.local', 'utf8')
const url = env
  .split('\n')
  .find((l) => l.startsWith('SUPABASE_DB_URL='))
  ?.split('=')
  .slice(1)
  .join('=')
  .trim()
  .replace(/^"|"$/g, '')

if (!url) {
  console.error('SUPABASE_DB_URL missing from .env.local')
  process.exit(1)
}

const client = new pg.Client({ connectionString: url, ssl: false })
await client.connect()
const sql = fs.readFileSync('migrations/add-exhibition-attendance-notifications-messages.sql', 'utf8')
await client.query(sql)
const { rows } = await client.query(
  "select table_name from information_schema.tables where table_name in ('exhibition_attendance','notifications','exhibition_messages') order by 1"
)
console.log('tables:', rows.map((r) => r.table_name).join(', '))
await client.end()
