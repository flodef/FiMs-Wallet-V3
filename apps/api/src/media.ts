import { createHmac, timingSafeEqual } from 'node:crypto'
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

export interface MediaConfig {
  dir: string
  secret: string
}

export function mediaConfig(env: Record<string, string | undefined> = process.env): MediaConfig | null {
  const dir = env['FIMS_MEDIA_DIR']?.trim()
  const secret = env['FIMS_MEDIA_SECRET']
  if (!dir || !secret || secret.length < MEDIA_SECRET_MIN_LENGTH) return null
  return { dir, secret }
}

export function meetingAudioExtension(mime: string): string | null {
  return MEDIA_MIME_EXTENSIONS[mime.trim().toLowerCase()] ?? null
}

export function isValidMeetingFile(file: string): boolean {
  return MEETING_FILE_RE.test(file)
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
  const config = mediaConfig()
  if (previous && previous !== audio.file && config && isValidMeetingFile(previous)) {
    await unlink(join(config.dir, previous)).catch(() => {})
  }
  return true
}

export async function deleteMeetingAudioFile(file: string | null | undefined): Promise<void> {
  const config = mediaConfig()
  if (!file || !config || !isValidMeetingFile(file)) return
  await unlink(join(config.dir, file)).catch(() => {})
}
