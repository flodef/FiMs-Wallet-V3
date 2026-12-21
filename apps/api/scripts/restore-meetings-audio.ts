/**
 * Meetings audio restoration, for the post-outage cleanup.
 *
 * The 11 pre-2026 meeting audios were archived in the Supabase bucket under
 * their original `FiMs Meeting <date>.<ext>` names (the strict upload flow
 * only produces `meeting-<id>-<hex>.<ext>` keys, and the signed media URLs
 * only accept those). This script, once the database is back:
 *   1. lists the bucket objects and the meetings rows
 *   2. for every row whose audio_file is missing from the bucket, finds the
 *      archive copy by date, copies it to a strict key owned by the row id,
 *      verifies the size, then points the row back at it
 *   3. moves the archive originals under an `archive/` prefix (invisible to
 *      the degraded-mode scan, kept as backup — mega.nz copies also exist)
 *   4. reports anything ambiguous for manual resolution, never guesses
 *
 * Usage:
 *   bun --env-file=.env scripts/restore-meetings-audio.ts            dry-run
 *   bun --env-file=.env scripts/restore-meetings-audio.ts --apply
 */
import { randomBytes } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import * as s from '../src/db/schema.js'
import { mediaConfig } from '../src/media.js'

const APPLY = process.argv.includes('--apply')

const env = (name: string) => {
  const v = process.env[name]
  if (!v) throw new Error(`Missing env var: ${name}`)
  return v
}

const supabaseConfig = mediaConfig()?.supabase
if (!supabaseConfig) throw new Error('Supabase media not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)')
const config = supabaseConfig

const headers = { apikey: config.key, authorization: `Bearer ${config.key}`, 'content-type': 'application/json' }

async function listObjects(): Promise<{ name: string; size: number }[]> {
  const res = await fetch(`${config.url}/storage/v1/object/list/${config.bucket}`, {
    body: JSON.stringify({ limit: 1000, offset: 0, prefix: '', sortBy: { column: 'name', order: 'asc' } }),
    headers,
    method: 'POST',
  })
  if (!res.ok) throw new Error(`list: HTTP ${res.status}`)
  const entries = (await res.json()) as { name: string; metadata?: { size?: number } }[]
  return entries.map((e) => ({ name: e.name, size: e.metadata?.size ?? 0 }))
}

async function copyObject(source: string, destination: string): Promise<boolean> {
  const res = await fetch(`${config.url}/storage/v1/object/copy`, {
    body: JSON.stringify({ bucketId: config.bucket, destinationKey: destination, sourceKey: source }),
    headers,
    method: 'POST',
  })
  return res.ok
}

async function deleteObject(key: string): Promise<boolean> {
  const res = await fetch(`${config.url}/storage/v1/object/${config.bucket}/${encodeURIComponent(key)}`, {
    headers,
    method: 'DELETE',
  })
  return res.ok
}

// Same archive-name matching as the degraded mode, including the April 2024
// post-date quirk (file named after the 22nd, meeting held on the 21st).
function archiveDate(file: string): string | null {
  const match = /^FiMs Meeting (\d{4}-\d{2}-\d{2})\.[a-z0-9]+$/.exec(file)
  if (!match) return null
  return match[1] === '2024-04-22' ? '2024-04-21' : (match[1] as string)
}

const objects = await listObjects()
console.log(`bucket: ${objects.length} objects`)
for (const o of objects) console.log(`  ${o.name} (${o.size}o)`)

const db = drizzle(neon(env('DATABASE_URL')), { schema: s })
const rows = await db.select().from(s.meetings)
console.log(`\ndb: ${rows.length} meetings`)

const objectByName = new Map(objects.map((o) => [o.name, o]))
const archiveByDate = new Map<string, { name: string; size: number }>()
for (const o of objects) {
  const date = archiveDate(o.name)
  if (date) archiveByDate.set(date, o)
}

type Action =
  | { kind: 'ok'; id: number }
  | { kind: 'restore'; id: number; archive: string; strictKey: string; size: number }
  | { kind: 'missing'; id: number; date: string; audioFile: string | null }

const actions: Action[] = []
for (const row of rows) {
  const audioFile = row.audioFile
  if (audioFile && objectByName.has(audioFile)) {
    actions.push({ id: row.id, kind: 'ok' })
    continue
  }
  const date = String(row.date).slice(0, 10)
  const archive = archiveByDate.get(date)
  if (!archive) {
    actions.push({ audioFile, date, id: row.id, kind: 'missing' })
    continue
  }
  const ext = archive.name.split('.').pop() ?? 'm4a'
  const strictKey = `meeting-${row.id}-${randomBytes(8).toString('hex')}.${ext}`
  actions.push({ archive: archive.name, id: row.id, kind: 'restore', size: archive.size, strictKey })
}

const ok = actions.filter((a) => a.kind === 'ok')
const restore = actions.filter((a) => a.kind === 'restore') as Extract<Action, { kind: 'restore' }>[]
const missingRows = actions.filter((a) => a.kind === 'missing') as Extract<Action, { kind: 'missing' }>[]
const orphans = objects.filter(
  (o) => !archiveDate(o.name) && !rows.some((r) => r.audioFile === o.name) && o.name !== '.meetings-snapshot.json',
)

console.log(
  `\n✓ already compliant: ${ok.length} | to restore: ${restore.length} | without archive: ${missingRows.length}`,
)
for (const m of missingRows)
  console.log(
    `  ⚠ meeting #${m.id} (${m.date}) — audio_file=${m.audioFile ?? 'null'} not found in bucket, no archive at that date`,
  )
for (const o of orphans) console.log(`  ⚠ orphan object in bucket: ${o.name}`)

if (!APPLY) {
  for (const r of restore) console.log(`  → #${r.id}: ${r.archive} ⇒ ${r.strictKey}`)
  console.log('\ndry-run — rerun with --apply to execute')
  process.exit(0)
}

for (const r of restore) {
  const copied = await copyObject(r.archive, r.strictKey)
  if (!copied) {
    console.error(`✗ #${r.id}: copy failed — row untouched`)
    continue
  }
  const check = await listObjects().then((objs) => objs.find((o) => o.name === r.strictKey))
  if (!check || check.size !== r.size) {
    console.error(`✗ #${r.id}: copy size mismatch — row untouched`)
    continue
  }
  await db.update(s.meetings).set({ audioFile: r.strictKey }).where(eq(s.meetings.id, r.id))
  const archived = await copyObject(r.archive, `archive/${r.archive}`)
  if (archived) await deleteObject(r.archive)
  console.log(`✓ #${r.id}: ${r.strictKey} in place, row remapped, original ${archived ? 'archived' : 'kept at root'}`)
}
console.log('\ndone')
