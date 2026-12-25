// cspell:ignore degr réunion Cumulvalue
/* Rescue mode for database outages (e.g. Neon monthly quota exhausted).
 *
 * When the primary Postgres becomes unreachable, read endpoints fall back to
 * alternative sources so members keep a useful, read-only app:
 *   - meetings: audio files scanned straight from the media volume, metadata
 *     from a write-through snapshot (or the committed seed for the Dec 2026
 *     outage, where no snapshot had ever been written)
 *   - users/tokens/member positions: the Google Sheet that predates the
 *     database and is still maintained for the FiMs NAV
 *   - sessions: stateless HMAC tokens instead of database rows
 *
 * Design rules:
 *   - degraded mode NEVER serves writes — mutations hit the database and fail
 *   - fallback only triggers on infrastructure errors (quota, connection,
 *     timeout), never on logic errors, which would mask bugs
 *   - every degraded answer is computed fresh from sources that stay within
 *     our own infrastructure (volume) or the already-trusted Sheet
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { Effect } from 'effect'
import { DatabaseError } from './db/service.js'
import { MEETINGS_SEED } from './degraded-meetings-seed.js'
import { type SupabaseMediaConfig, supabaseSignDownload } from './media.js'

// ---------------------------------------------------------------------------
// Infrastructure-error detection
// ---------------------------------------------------------------------------

const INFRA_PATTERNS = [
  'exceeded the quota',
  'econnrefused',
  'econnreset',
  'etimedout',
  'timeout',
  'enotfound',
  'eai_again',
  'connection terminated',
  'connection refused',
  'network error',
  'fetch failed',
  'socket',
]

export function isInfraDbError(cause: unknown): boolean {
  // Drizzle wraps driver failures in a generic "Failed query" Error — the
  // infrastructure signature (Neon quota, socket, timeout) only appears
  // deeper in the cause chain, so walk it with a depth cap.
  let current = cause
  for (let depth = 0; current && depth < 6; depth++) {
    const text = String(current instanceof Error ? current.message : current).toLowerCase()
    if (INFRA_PATTERNS.some((pattern) => text.includes(pattern))) return true
    current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined
  }
  return false
}

/** Runs `fallback` only when `effect` fails with an infrastructure database
 * error; any other failure propagates unchanged. */
export const withDegraded = <A, E, R, A2, E2, R2>(
  effect: Effect.Effect<A, E, R>,
  fallback: (error: DatabaseError) => Effect.Effect<A2, E2, R2>,
): Effect.Effect<A | A2, E | E2, R | R2> =>
  effect.pipe(
    Effect.catchIf(
      (error) => error instanceof DatabaseError && isInfraDbError((error as DatabaseError).cause),
      (error) => fallback(error as DatabaseError),
    ),
  ) as Effect.Effect<A | A2, E | E2, R | R2>

// ---------------------------------------------------------------------------
// Google Sheet fallback source (member list, token prices)
// ---------------------------------------------------------------------------

const SHEET_CACHE_TTL_MS = 5 * 60 * 1000
const sheetCache = new Map<string, { at: number; rows: string[][] }>()

/** Test hook: the 5-minute sheet cache is module-level, so specs that stub
 * fetch per-case must be able to start from a cold cache. */
export function sheetCacheClear() {
  sheetCache.clear()
}

async function fetchSheetTab(tab: string, range: string): Promise<string[][]> {
  const key = `${tab}!${range}`
  const cached = sheetCache.get(key)
  if (cached && Date.now() - cached.at < SHEET_CACHE_TTL_MS) return cached.rows
  const spreadsheetId = process.env['GOOGLE_SPREADSHEET_ID']
  const apiKey = process.env['GOOGLE_API_KEY']
  if (!spreadsheetId || !apiKey) return []
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/` +
    `${encodeURIComponent(tab)}!${range}?valueRenderOption=UNFORMATTED_VALUE&key=${apiKey}`
  const response = await fetch(url, { headers: { Referer: 'https://www.fims.fi' } })
  if (!response.ok) throw new Error(`sheet ${tab}: HTTP ${response.status}`)
  const data = (await response.json()) as { values?: unknown[][] }
  const rows = (data.values ?? []).map((row) => row.map((cell) => String(cell ?? '')))
  sheetCache.set(key, { at: Date.now(), rows })
  return rows
}

export interface SheetMember {
  address: string
  flip: number
  fims: number
  fsol: number
  id: number
  invested: number | null
  isPublic: boolean
  name: string
  profitValue: number | null
  total: number
  yearlyYield: number | null
}

/** Portfolio tab: legacy id, name, wallet address, visibility, positions,
 * total — the same source the v1 app was built on. Rows without a base58-ish
 * address (legacy pseudo-only members) still appear, they just cannot sign in. */
/** Sheet cell -> number, keeping 0 as a real value; blank and NaN -> null. */
const numberOrNull = (cell: string | undefined): number | null => {
  const value = Number(cell ?? '')
  return (cell ?? '') === '' || Number.isNaN(value) ? null : value
}

export async function sheetMembers(): Promise<SheetMember[]> {
  const rows = await fetchSheetTab('Portfolio', 'A1:L100')
  const members: SheetMember[] = []
  for (const row of rows.slice(1)) {
    const [id, name, address, isPublic, fsol, fims, flip, total, invested, profitValue, , yearlyYield] = row
    if (!id || !name || Number.isNaN(Number(id))) continue
    members.push({
      address: address ?? '',
      fims: Number(fims) || 0,
      flip: Number(flip) || 0,
      fsol: Number(fsol) || 0,
      id: Number(id),
      invested: numberOrNull(invested),
      isPublic: (isPublic ?? '').toLowerCase() === 'true',
      name,
      profitValue: numberOrNull(profitValue),
      total: Number(total) || 0,
      yearlyYield: numberOrNull(yearlyYield),
    })
  }
  return members
}

// Per-member history tab, named after the legacy member id ('3', '7', …):
// A = date as a Google Sheets serial number, C = Cumulvalue (invested),
// I = Total. Rows come newest-first in the sheet; the API contract is
// ascending, same as the user_historic table ordering.
export interface SheetUserHistoricPoint {
  date: Date
  invested: number
  total: number | null
  userId: number
}

const SHEET_SERIAL_EPOCH_MS = Date.UTC(1899, 11, 30)

/** Google Sheets serial date -> Date, null when blank/NaN/non-positive. */
export function sheetSerialDate(cell: string | undefined): Date | null {
  const serial = Number(cell ?? '')
  if ((cell ?? '') === '' || Number.isNaN(serial) || serial <= 0) return null
  return new Date(SHEET_SERIAL_EPOCH_MS + serial * 86_400_000)
}

export async function sheetUserHistoric(userId: number): Promise<SheetUserHistoricPoint[]> {
  try {
    const rows = await fetchSheetTab(String(userId), 'A1:I2000')
    const points: SheetUserHistoricPoint[] = []
    for (const row of rows) {
      const [serial, , invested, , , , , , total] = row
      const date = sheetSerialDate(serial)
      if (!date) continue
      const investedNumber = Number(invested ?? '')
      const totalNumber = Number(total ?? '')
      points.push({
        date,
        invested: Number.isNaN(investedNumber) ? 0 : investedNumber,
        total: (total ?? '') === '' || Number.isNaN(totalNumber) ? null : totalNumber,
        userId,
      })
    }
    return points.sort((a, b) => a.date.getTime() - b.date.getTime())
  } catch {
    return []
  }
}

export async function sheetMemberAddresses(): Promise<Set<string>> {
  const members = await sheetMembers().catch(() => [])
  return new Set(members.map((m) => m.address).filter((a) => a.length >= 32))
}

/** Tokens tab: A Token, B Name, C MintAddress, D Value, E Yearly Yield,
 * F Inception Yield, G Inception Price, H Duration, I Volatility,
 * J Description. Every numeric column keeps 0 as a real value — FiMs
 * volatility IS 0, which is not the same as unknown. */
export interface SheetToken {
  address: string | null
  description: string | null
  duration: number | null
  inceptionPrice: number | null
  inceptionYield: number | null
  name: string
  symbol: string
  value: number | null
  volatility: number | null
  yearlyYield: number | null
}

export async function sheetTokens(): Promise<SheetToken[]> {
  const rows = await fetchSheetTab('Tokens', 'A1:J40')
  const tokens: SheetToken[] = []
  for (const row of rows.slice(1)) {
    const [
      symbol,
      name,
      address,
      value,
      yearlyYield,
      inceptionYield,
      inceptionPrice,
      duration,
      volatility,
      description,
    ] = row
    if (!symbol) continue
    tokens.push({
      address: (address ?? '') === '' ? null : (address ?? null),
      description: (description ?? '') === '' ? null : (description ?? null),
      duration: numberOrNull(duration),
      inceptionPrice: numberOrNull(inceptionPrice),
      inceptionYield: numberOrNull(inceptionYield),
      name: name ?? symbol,
      symbol,
      value: numberOrNull(value),
      volatility: numberOrNull(volatility),
      yearlyYield: numberOrNull(yearlyYield),
    })
  }
  return tokens
}

/** Price tab: row 1 = header "Date" then one column per token in the
 * exact `fimsPriceKey` format ("FiMs Token (FiMs)"). Column A is a Google
 * serial date, rows come newest first. Headers are exposed as-is — the
 * "EUR to USD (EURC)" conversion column is just another series, no special
 * casing. Blank, NaN and non-positive prices are skipped. */
export interface SheetPricePoint {
  date: Date
  price: number
  token: string
}

export async function sheetPrices(token?: string): Promise<SheetPricePoint[]> {
  try {
    const rows = await fetchSheetTab('Price', 'A1:Z3000')
    const [header, ...body] = rows
    if (!header || header.length < 2) return []
    const tokens = header.slice(1)
    const points: SheetPricePoint[] = []
    for (const row of body) {
      const date = sheetSerialDate(row[0])
      if (!date) continue
      for (const [columnIndex, key] of tokens.entries()) {
        if (!key) continue
        if (token !== undefined && key !== token) continue
        const price = Number(row[columnIndex + 1] ?? '')
        if ((row[columnIndex + 1] ?? '') === '' || Number.isNaN(price) || price <= 0) continue
        points.push({ date, price, token: key })
      }
    }
    return points.sort((a, b) => a.date.getTime() - b.date.getTime() || (a.token < b.token ? -1 : 1))
  } catch {
    return []
  }
}

/** Transactions tab: A id, B date (ISO string), C legacy user id, D wallet
 * address, E movement, F cost, G token, H amount — newest first. This is
 * the v1 feed verbatim: the ledger table was migrated FROM this tab, so in
 * degraded mode it serves members their history almost exactly (post-
 * migration rows and admin edits are missing — honest degradation). Type
 * stays null: clients re-derive it with the v1 movement/cost rule. */
export interface SheetTransaction {
  address: string
  amount: null | string
  cost: number
  createdAt: Date
  date: Date
  donationAmount: null
  donationTarget: null
  id: number
  movement: number
  requestId: null
  signature: null
  token: null | string
  type: null
  userId: null | number
}

export async function sheetTransactions(): Promise<SheetTransaction[]> {
  try {
    const rows = await fetchSheetTab('Transactions', 'A1:H2000')
    const transactions: SheetTransaction[] = []
    for (const row of rows.slice(1)) {
      const [id, dateCell, userId, address, movement, cost, token, amount] = row
      const idNumber = Number(id ?? '')
      const date = new Date(dateCell ?? '')
      if ((id ?? '') === '' || Number.isNaN(idNumber) || Number.isNaN(date.getTime())) continue
      transactions.push({
        address: address ?? '',
        amount: (amount ?? '') === '' ? null : (amount ?? null),
        cost: Number(cost ?? '') || 0,
        createdAt: date,
        date,
        donationAmount: null,
        donationTarget: null,
        id: idNumber,
        movement: Number(movement ?? '') || 0,
        requestId: null,
        signature: null,
        token: (token ?? '') === '' ? null : (token ?? null),
        type: null,
        userId: (userId ?? '') === '' || Number.isNaN(Number(userId)) ? null : Number(userId),
      })
    }
    return transactions
  } catch {
    return []
  }
}

/** Dashboard tab: row 1 is a "Last updated" notice, then one row per metric
 * (A label, B value, C ratio) — the v1 community dashboard verbatim. */
export interface SheetDashboardMetric {
  label: string
  ratio: number | null
  value: number
}

export async function sheetDashboard(): Promise<SheetDashboardMetric[]> {
  try {
    const rows = await fetchSheetTab('Dashboard', 'A1:C30')
    const metrics: SheetDashboardMetric[] = []
    for (const row of rows.slice(1)) {
      const [label, value, ratio] = row
      const valueNumber = Number(value ?? '')
      if (!label || (value ?? '') === '' || Number.isNaN(valueNumber)) continue
      metrics.push({ label, ratio: numberOrNull(ratio), value: valueNumber })
    }
    return metrics
  } catch {
    return []
  }
}

/** Historic tab: A date serial, B invested, C gains, D assets (the treasury
 * total). Rows newest-first in the sheet; the API contract is ascending. */
export interface SheetHistoricPoint {
  date: Date
  invested: number
  treasury: number | null
}

export async function sheetHistoric(): Promise<SheetHistoricPoint[]> {
  try {
    const rows = await fetchSheetTab('Historic', 'A1:D2000')
    const points: SheetHistoricPoint[] = []
    for (const row of rows.slice(1)) {
      const [serial, invested, , assets] = row
      const date = sheetSerialDate(serial)
      if (!date) continue
      const investedNumber = Number(invested ?? '')
      const assetsNumber = Number(assets ?? '')
      points.push({
        date,
        invested: Number.isNaN(investedNumber) ? 0 : investedNumber,
        treasury: (assets ?? '') === '' || Number.isNaN(assetsNumber) ? null : assetsNumber,
      })
    }
    return points.sort((a, b) => a.date.getTime() - b.date.getTime())
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Stateless degraded sessions
// ---------------------------------------------------------------------------

// HMAC-signed bearer tokens, minted when the sessions table is unreachable.
// They carry their own expiry and need no storage, at the cost of revocation
// and sliding renewal — acceptable for a read-only rescue window. The media
// secret double-duties as the signing key with a distinct domain separator,
// so a token can never be confused with a media URL signature.
const STATELESS_PREFIX = 'dg1'
// 8 days: covers a typical quota-reset rescue window with a single sign-in.
const STATELESS_TTL_MS = 8 * 24 * 60 * 60 * 1000

function sessionSecret(): string | null {
  const secret = process.env['FIMS_MEDIA_SECRET']
  return secret && secret.length >= 32 ? secret : null
}

const signSession = (secret: string, address: string, expiry: number) =>
  createHmac('sha256', secret).update(`fims-degraded-session\n${address}\n${expiry}`).digest('hex')

export function issueStatelessSession(address: string): { expiresAt: Date; token: string } | null {
  const secret = sessionSecret()
  if (!secret) return null
  const expiry = Date.now() + STATELESS_TTL_MS
  return {
    expiresAt: new Date(expiry),
    token: `${STATELESS_PREFIX}.${Buffer.from(address, 'utf8').toString('base64url')}.${expiry}.${signSession(secret, address, expiry)}`,
  }
}

export function verifyStatelessSession(token: string): string | null {
  const secret = sessionSecret()
  if (!secret) return null
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== STATELESS_PREFIX) return null
  const [, addressB64, expiryText, sig] = parts
  const expiry = Number(expiryText)
  if (!Number.isSafeInteger(expiry) || expiry < Date.now()) return null
  let address: string
  try {
    address = Buffer.from(addressB64 ?? '', 'base64url').toString('utf8')
  } catch {
    return null
  }
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return null
  const expected = Buffer.from(signSession(secret, address, expiry), 'hex')
  const provided = Buffer.from(sig ?? '', 'hex')
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return null
  return address
}

// ---------------------------------------------------------------------------
// Meetings: Supabase bucket scan + write-through snapshot object
// ---------------------------------------------------------------------------

export const MEETINGS_SNAPSHOT_OBJECT = '.meetings-snapshot.json'

export interface MeetingSnapshotRow {
  audioBytes: number | null
  audioFile: string | null
  audioMime: string | null
  date: string
  durationSec: number | null
  id: number
  notes: string
  title: string
}

export interface ScannedAudio {
  bytes: number
  file: string
  mtime: string
}

function supabaseHeaders(config: SupabaseMediaConfig): Record<string, string> {
  return { apikey: config.key, authorization: `Bearer ${config.key}` }
}

/** Lists every object in the meetings bucket — the one storage operation the
 * database outage cannot take away, since the service key talks to Supabase
 * directly. */
export async function scanMeetingAudioFiles(config: SupabaseMediaConfig): Promise<ScannedAudio[]> {
  try {
    const res = await fetch(`${config.url}/storage/v1/object/list/${config.bucket}`, {
      body: JSON.stringify({ limit: 1000, offset: 0, prefix: '', sortBy: { column: 'name', order: 'asc' } }),
      headers: { ...supabaseHeaders(config), 'content-type': 'application/json' },
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return []
    const entries = (await res.json()) as Array<{ name?: string; updated_at?: string; metadata?: { size?: number } }>
    return entries
      .filter((e) => typeof e.name === 'string' && e.name !== MEETINGS_SNAPSHOT_OBJECT)
      .map((e) => ({
        bytes: e.metadata?.size ?? 0,
        file: e.name as string,
        mtime: e.updated_at ?? '',
      }))
  } catch {
    return []
  }
}

export async function readMeetingsSnapshot(config: SupabaseMediaConfig): Promise<MeetingSnapshotRow[] | null> {
  const signed = await supabaseSignDownload(config, MEETINGS_SNAPSHOT_OBJECT, 60)
  if (!signed) return null
  try {
    const res = await fetch(signed, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return null
    const rows = (await res.json()) as unknown
    return Array.isArray(rows) ? (rows as MeetingSnapshotRow[]) : null
  } catch {
    return null
  }
}

/** Write-through cache: every healthy database read refreshes the snapshot
 * object, so a future outage starts with fresh metadata instead of the seed. */
export function writeMeetingsSnapshot(config: SupabaseMediaConfig, rows: MeetingSnapshotRow[]): void {
  void fetch(`${config.url}/storage/v1/object/${config.bucket}/${encodeURIComponent(MEETINGS_SNAPSHOT_OBJECT)}`, {
    body: JSON.stringify(rows),
    headers: { ...supabaseHeaders(config), 'content-type': 'application/json', 'x-upsert': 'true' },
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {})
}

/* Reconstruction metadata for one scanned object. Strict keys carry their
 * meeting id; the pre-2026 archive copies carry the meeting date in their
 * original `FiMs Meeting <date>` name — both resolve against the committed
 * seed without any database. */
export function matchSeedByDate(file: string): (typeof MEETINGS_SEED)[number] | null {
  const match = /^FiMs Meeting (\d{4}-\d{2}-\d{2})\.[a-z0-9]+$/.exec(file)
  if (!match) return null
  // The April 2024 file is named after the post date while the meeting was
  // held on the 21st — same mapping the import used.
  const date = match[1] === '2024-04-22' ? '2024-04-21' : (match[1] as string)
  return MEETINGS_SEED.find((s) => s.date === date) ?? null
}

// ---------------------------------------------------------------------------
// Health probe shared with the /fims/health endpoint
// ---------------------------------------------------------------------------

const PROBE_CACHE_MS = 30 * 1000
let probeCache: { at: number; degraded: boolean } | null = null

export function noteProbeResult(degraded: boolean): void {
  probeCache = { at: Date.now(), degraded }
}

export function cachedProbeResult(): { at: number; degraded: boolean } | null {
  return probeCache && Date.now() - probeCache.at < PROBE_CACHE_MS ? probeCache : null
}
