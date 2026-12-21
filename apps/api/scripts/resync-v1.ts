/**
 * Incremental resync: legacy Vercel Postgres (v1) transactions → Neon (v3).
 *
 * The December 2026 Neon outage left v1 as the only write-capable wallet:
 * any operation entered there while v3 was down must be replayed into the
 * v3 ledger once Neon is back. The original ETL (migrate.ts) is one-shot
 * and destructive-adjacent; this script is incremental and idempotent.
 *
 * Usage:
 *   bun --env-file=.env scripts/resync-v1.ts            dry-run (default)
 *   bun --env-file=.env scripts/resync-v1.ts --apply    insert missing rows
 *
 * Dedupe natural key per row: date | address | movement | cost | token | amount
 * — the v1/v3 serial ids are unrelated, content equality is the only safe
 * comparison. Rows whose v1 userid cannot be mapped to a v3 user (by wallet
 * address) are reported and SKIPPED, never guessed.
 */
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import postgres from 'postgres'
import * as s from '../src/db/schema.js'

const APPLY = process.argv.includes('--apply')

const env = (name: string) => {
  const v = process.env[name]
  if (!v) throw new Error(`Missing env var: ${name}`)
  return v
}

// Same rule as the original ETL: |movement - cost| ≈ 0 means donation/payment.
const deriveTxType = (movement: number, cost: number) => {
  const special = Math.abs(movement - cost) < 0.01
  return movement > 0 ? (special ? 'donation' : 'deposit') : special ? 'payment' : 'withdrawal'
}

const num = (v: unknown): number => (v === '' || v == null || Number.isNaN(Number(v)) ? 0 : Number(v))

function naturalKey(t: {
  date: Date
  address: string
  movement: number
  cost: number
  token: string | null
  amount: string | null
}) {
  return [
    t.date.toISOString().slice(0, 10),
    t.address,
    Number(t.movement),
    Number(t.cost),
    t.token ?? '',
    t.amount == null ? '' : Number(t.amount),
  ].join('|')
}

// ---------------------------------------------------------------------------
// Source: legacy v1 Postgres
// ---------------------------------------------------------------------------
const pg = postgres(env('POSTGRES_URL'), { max: 1, ssl: 'require' })
const v1Txs = (await pg`SELECT * FROM transactions ORDER BY id`) as {
  id: number
  date: string
  address: string
  movement: string | number
  cost: string | number
  userid: number | null
  token: string | null
  amount: string | number | null
  type: string | null
}[]
const v1Users = (await pg`SELECT * FROM users`) as { id: number; name: string; address: string; ispublic: boolean }[]
await pg.end()
console.log(`v1: ${v1Txs.length} transactions, ${v1Users.length} users`)

// ---------------------------------------------------------------------------
// Target: v3 Neon
// ---------------------------------------------------------------------------
const db = drizzle(neon(env('DATABASE_URL')), { schema: s })
const v3Txs = await db.select().from(s.transactions)
const v3Users = await db.select().from(s.users)
console.log(`v3: ${v3Txs.length} transactions, ${v3Users.length} users`)

// v1 userid → v3 user id, keyed on the wallet address (the strong identity)
const v3UserIdByAddress = new Map(v3Users.map((u) => [u.address, u.id]))
const v1UserById = new Map(v1Users.map((u) => [u.id, u]))

const existing = new Set(
  v3Txs.map((t) =>
    naturalKey({
      address: t.address,
      amount: t.amount,
      cost: t.cost,
      date: t.date,
      movement: t.movement,
      token: t.token,
    }),
  ),
)

const missing: { row: typeof s.transactions.$inferInsert; v1Id: number; v1UserName: string }[] = []
const unmapped: { v1Id: number; address: string; v1UserName: string }[] = []
let alreadyPresent = 0

for (const t of v1Txs) {
  const date = new Date(t.date)
  if (Number.isNaN(date.getTime())) continue
  const row = {
    address: t.address,
    amount: t.amount == null ? null : `${num(t.amount)}`,
    cost: num(t.cost),
    date,
    movement: num(t.movement),
    token: t.token?.trim() || null,
    type: (t.type as (typeof s.transactions.$inferInsert)['type']) ?? deriveTxType(num(t.movement), num(t.cost)),
  }
  if (existing.has(naturalKey({ ...row, amount: row.amount }))) {
    alreadyPresent++
    continue
  }
  const v1User = t.userid != null ? v1UserById.get(t.userid) : undefined
  const v3UserId = v3UserIdByAddress.get(t.address)
  if (v3UserId == null) {
    unmapped.push({ address: t.address, v1Id: t.id, v1UserName: v1User?.name ?? '?' })
    continue
  }
  missing.push({ row: { ...row, userId: v3UserId }, v1Id: t.id, v1UserName: v1User?.name ?? '?' })
}

console.log(`\nalready present: ${alreadyPresent} | to import: ${missing.length} | unmapped: ${unmapped.length}`)

for (const u of unmapped) {
  console.log(
    `  ⚠ v1#${u.v1Id} — address ${u.address.slice(0, 12)}… (${u.v1UserName}) has no v3 user: create the member first, then rerun`,
  )
}

const shown = missing.slice(0, 20)
for (const m of shown) {
  console.log(
    `  + v1#${m.v1Id} ${m.row.date.toISOString().slice(0, 10)} ${m.v1UserName}: ${m.row.movement}€ / ${m.row.amount ?? '-'} ${m.row.token ?? '-'} (${m.row.type})`,
  )
}
if (missing.length > shown.length) console.log(`  … and ${missing.length - shown.length} more`)

if (!APPLY) {
  console.log('\ndry-run — rerun with --apply to insert')
  process.exit(0)
}

if (missing.length) {
  await db.insert(s.transactions).values(missing.map((m) => m.row))
  console.log(`\n✓ ${missing.length} transactions inserted into v3`)
} else {
  console.log('\nnothing to insert — ledgers already in sync')
}
