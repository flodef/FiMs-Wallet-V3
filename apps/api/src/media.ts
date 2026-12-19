import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { neon } from '@neondatabase/serverless'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { meetings } from './db/schema.js'
import type { Db } from './db/service.js'

// Meetings audio is private member content stored on the service volume. URLs
// are capability tokens: an HMAC over method, resource and expiry — never the
// database id alone, never a client-controlled path.
export const MEDIA_MAX_BYTES = 300 * 1024 * 1024
export const MEDIA_SECRET_MIN_LENGTH = 32
export const MEDIA_UPLOAD_MAX_AGE_MS = 15 * 60 * 1000

export const MEDIA_MIME_EXTENSIONS: Record<string, string> = {
  'audio/aac': '.m4a',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
  'audio/x-m4a': '.m4a',
}

const MEETING_FILE_RE = /^meeting-[1-9][0-9]*-[0-9a-f]{16}\.(ogg|mp3|m4a|wav|webm)$/

export interface SupabaseMediaConfig {
  bucket: string
  key: string
  url: string
}

export interface MediaConfig {
  secret: string
  dir?: string | undefined
  supabase?: SupabaseMediaConfig | undefined
}

// Storage backends: the legacy host volume (FIMS_MEDIA_DIR, Railway interlude)
// and Supabase object storage (the serverless one — function memory and the
// catch-all body buffering make byte proxying impossible, so every byte flows
// directly between the client and Supabase through signed URLs). Either one
// suffices; both may be absent, in which case media is unavailable.
export function mediaConfig(env: Record<string, string | undefined> = process.env): MediaConfig | null {
  const secret = env['FIMS_MEDIA_SECRET']
  if (!secret || secret.length < MEDIA_SECRET_MIN_LENGTH) return null
  const dir = env['FIMS_MEDIA_DIR']?.trim() || undefined
  const url = env['SUPABASE_URL']?.trim().replace(/\/+$/, '')
  const key = env['SUPABASE_SERVICE_ROLE_KEY']?.trim()
  const supabase = url && key ? { bucket: env['FIMS_MEDIA_BUCKET']?.trim() || 'fims-meetings', key, url } : undefined
  if (!dir && !supabase) return null
  return { dir, secret, supabase }
}

export function meetingAudioExtension(mime: string): string | null {
  return MEDIA_MIME_EXTENSIONS[mime.trim().toLowerCase()] ?? null
}

export function isValidMeetingFile(file: string): boolean {
  return MEETING_FILE_RE.test(file)
}

// Server-generated object key — never client-controlled. The embedded meeting
// id lets upload-completion verify the object belongs to the row it claims.
export function generateMeetingFileKey(meetingId: number, ext: string): string {
  return `meeting-${meetingId}-${randomBytes(8).toString('hex')}${ext}`
}

/** The meeting id embedded in a valid key, or null when malformed. */
export function meetingFileKeyOwner(file: string): number | null {
  if (!isValidMeetingFile(file)) return null
  return Number(file.slice('meeting-'.length, file.indexOf('-', 'meeting-'.length)))
}

function hmac(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

function safeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

export const mediaGetPayload = (file: string, exp: number) => `get\n${file}\n${exp}`
export const mediaPutPayload = (meetingId: number, mime: string, exp: number) => `put\n${meetingId}\n${mime}\n${exp}`

export function signMediaGet(secret: string, file: string, exp: number): string {
  return hmac(secret, mediaGetPayload(file, exp))
}

export function signMediaPut(secret: string, meetingId: number, mime: string, exp: number): string {
  return hmac(secret, mediaPutPayload(meetingId, mime, exp))
}

export function verifyMediaGet(secret: string, file: string, exp: number, sig: string, now = Date.now()): boolean {
  return Number.isSafeInteger(exp) && exp > now && safeHexEqual(sig, signMediaGet(secret, file, exp))
}

export function verifyMediaPut(
  secret: string,
  meetingId: number,
  mime: string,
  exp: number,
  sig: string,
  now = Date.now(),
): boolean {
  return (
    Number.isSafeInteger(exp) &&
    exp > now &&
    exp - now <= MEDIA_UPLOAD_MAX_AGE_MS &&
    safeHexEqual(sig, signMediaPut(secret, meetingId, mime, exp))
  )
}

export function signedMediaGetPath(secret: string, file: string, exp: number): string {
  return `/media/meetings/${file}?exp=${exp}&sig=${signMediaGet(secret, file, exp)}`
}

export function signedMediaPutPath(secret: string, meetingId: number, mime: string, exp: number): string {
  return `/media/upload/${meetingId}?exp=${exp}&sig=${signMediaPut(secret, meetingId, mime, exp)}&mime=${encodeURIComponent(mime)}`
}

export interface ByteRange {
  end: number
  start: number
}

// One byte range only (what browsers use for audio seeking). Returns null for
// syntactically valid-but-unsatisfiable or malformed ranges; callers answer 416.
export function parseByteRange(header: string | null | undefined, size: number): ByteRange | null | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || size < 1) return null
  let start: number
  let end: number
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null
    end = Math.min(end, size - 1)
  }
  return start >= size ? null : { end, start }
}

// server.ts is outside the api package but runs in the same Node process;
// these env-bound helpers keep the drizzle dependency inside apps/api.
function envDb(): Db | null {
  const url = process.env['DATABASE_URL']
  return url ? (drizzle(neon(url), { schema: { meetings } }) as unknown as Db) : null
}

export async function meetingExistsInEnv(meetingId: number): Promise<boolean | null> {
  const db = envDb()
  if (!db) return null
  const rows = await db.select({ id: meetings.id }).from(meetings).where(eq(meetings.id, meetingId))
  return !!rows[0]
}

export async function recordMeetingAudioInEnv(
  meetingId: number,
  audio: { bytes: number; file: string; mime: string; sha256: string },
): Promise<boolean | null> {
  const db = envDb()
  if (!db) return null
  return recordMeetingAudio(db, meetingId, audio)
}

// Called by the raw Node upload endpoint after the stream has safely landed
// under its final server-generated name. Replacing audio deletes the previous
// file only after the database row points at the new one.
export async function recordMeetingAudio(
  db: Db,
  meetingId: number,
  audio: { bytes: number; file: string; mime: string; sha256: string },
): Promise<boolean> {
  const existing = await db.select({ audioFile: meetings.audioFile }).from(meetings).where(eq(meetings.id, meetingId))
  if (!existing[0]) return false
  const rows = await db
    .update(meetings)
    .set({
      audioBytes: audio.bytes,
      audioFile: audio.file,
      audioMime: audio.mime,
      audioSha256: audio.sha256,
      updatedAt: new Date(),
    })
    .where(eq(meetings.id, meetingId))
    .returning({ id: meetings.id })
  if (!rows[0]) return false
  const previous = existing[0].audioFile
  if (previous && previous !== audio.file) await deleteMeetingAudioFile(previous)
  return true
}

export async function deleteMeetingAudioFile(file: string | null | undefined): Promise<void> {
  const config = mediaConfig()
  if (!file || !config || !isValidMeetingFile(file)) return
  if (config.supabase) await supabaseRemoveObject(config.supabase, file).catch(() => {})
  if (config.dir) await unlink(join(config.dir, file)).catch(() => {})
}

// --- Supabase object storage primitives (REST, no SDK dependency) ----------
// Every shape was verified live against the storage API: signed download
// creation fails with 404 when the object is missing, the upload URL accepts
// a raw PUT body, and a HEAD on a signed download URL reports the exact size.

const SUPABASE_FETCH_TIMEOUT_MS = 10_000

function supabaseHeaders(config: SupabaseMediaConfig): Record<string, string> {
  return { apikey: config.key, authorization: `Bearer ${config.key}` }
}

/** Absolute signed download URL for `objectKey`, or null when the object is
 *  missing or the storage API fails. */
export async function supabaseSignDownload(
  config: SupabaseMediaConfig,
  objectKey: string,
  expiresInSec: number,
): Promise<string | null> {
  try {
    const res = await fetch(`${config.url}/storage/v1/object/sign/${config.bucket}/${encodeURIComponent(objectKey)}`, {
      body: JSON.stringify({ expiresIn: expiresInSec }),
      headers: { ...supabaseHeaders(config), 'content-type': 'application/json' },
      method: 'POST',
      signal: AbortSignal.timeout(SUPABASE_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { signedURL?: string }
    return body.signedURL ? `${config.url}/storage/v1${body.signedURL}` : null
  } catch {
    return null
  }
}

/** Absolute signed upload URL for a NEW object — the client PUTs the raw
 *  bytes straight to Supabase, they never transit through the function. */
export async function supabaseCreateUploadUrl(config: SupabaseMediaConfig, objectKey: string): Promise<string | null> {
  try {
    const res = await fetch(
      `${config.url}/storage/v1/object/upload/sign/${config.bucket}/${encodeURIComponent(objectKey)}`,
      {
        body: '{}',
        headers: { ...supabaseHeaders(config), 'content-type': 'application/json' },
        method: 'POST',
        signal: AbortSignal.timeout(SUPABASE_FETCH_TIMEOUT_MS),
      },
    )
    if (!res.ok) return null
    const body = (await res.json()) as { url?: string }
    return body.url ? `${config.url}/storage/v1${body.url}` : null
  } catch {
    return null
  }
}

/** Exact byte size of an object, or null when missing/unreachable. Signing
 *  already proves existence (404 otherwise); the HEAD pins the size. */
export async function supabaseObjectSize(config: SupabaseMediaConfig, objectKey: string): Promise<number | null> {
  const signed = await supabaseSignDownload(config, objectKey, 60)
  if (!signed) return null
  try {
    const res = await fetch(signed, { method: 'HEAD', signal: AbortSignal.timeout(SUPABASE_FETCH_TIMEOUT_MS) })
    if (!res.ok) return null
    const size = Number(res.headers.get('content-length'))
    return Number.isSafeInteger(size) && size >= 0 ? size : null
  } catch {
    return null
  }
}

export async function supabaseRemoveObject(config: SupabaseMediaConfig, objectKey: string): Promise<void> {
  await fetch(`${config.url}/storage/v1/object/${config.bucket}/${encodeURIComponent(objectKey)}`, {
    headers: supabaseHeaders(config),
    method: 'DELETE',
    signal: AbortSignal.timeout(SUPABASE_FETCH_TIMEOUT_MS),
  }).catch(() => {})
}

// --- Serverless serving ------------------------------------------------------
// The browser only ever sees same-origin HMAC URLs; this endpoint verifies
// the capability and answers a redirect to a short-lived signed Supabase URL.
// Bytes flow Supabase → client directly: function memory stays flat, native
// range support (audio seeking) comes for free. The signed URL outlives the
// HMAC one slightly so a page loaded near expiry still plays.

export const MEDIA_DOWNLOAD_SIGN_TTL_SEC = 6 * 3600

export type MediaServeResult = { status: 302; location: string } | { status: 400 | 403 | 404 | 503; error: string }

export async function serveMeetingMediaRedirect(
  file: string,
  exp: number,
  sig: string,
  now = Date.now(),
): Promise<MediaServeResult> {
  const config = mediaConfig()
  if (!config) return { error: 'media storage not configured', status: 503 }
  if (!isValidMeetingFile(file)) return { error: 'not found', status: 404 }
  if (!verifyMediaGet(config.secret, file, exp, sig, now)) return { error: 'invalid media signature', status: 403 }
  if (!config.supabase) return { error: 'media storage not configured', status: 503 }
  const location = await supabaseSignDownload(config.supabase, file, MEDIA_DOWNLOAD_SIGN_TTL_SEC)
  if (!location) return { error: 'not found', status: 404 }
  return { location, status: 302 }
}
