// cspell:ignore réunion
import { HttpServerRequest } from '@effect/platform'
import { asc, desc, eq } from 'drizzle-orm'
import { Effect, type Schema } from 'effect'
import { meetings, users } from '../../../db/schema.js'
import { type DatabaseError, withDb } from '../../../db/service.js'
import {
  matchSeedByDate,
  readMeetingsSnapshot,
  scanMeetingAudioFiles,
  sheetMemberAddresses,
  withDegraded,
  writeMeetingsSnapshot,
} from '../../../degraded.js'
import {
  deleteMeetingAudioFile,
  generateMeetingFileKey,
  MEDIA_DOWNLOAD_SIGN_TTL_SEC,
  MEDIA_MAX_BYTES,
  MEDIA_UPLOAD_MAX_AGE_MS,
  mediaConfig,
  meetingAudioExtension,
  meetingFileKeyOwner,
  recordMeetingAudio,
  signedMediaGetPath,
  supabaseCreateUploadUrl,
  supabaseObjectSize,
  supabaseSignDownload,
} from '../../../media.js'
import { AuthForbidden, isAdminAddress, requireAdmin, verifyWalletRequest } from '../../../services/auth/service.js'
import type { CreateMeetingBody, MeetingUploadCompleteBody, MeetingUploadUrlBody, UpdateMeetingBody } from '../api.js'
import { BadRequest, MediaUnavailable } from '../api.js'
import { addressLinkedToUser, auditAdmin, insertFailed, notFound } from '../helpers.js'

const MEDIA_URL_TTL_MS = 6 * 60 * 60 * 1000

type MeetingRow = typeof meetings.$inferSelect

function toMeeting(row: MeetingRow, now = Date.now()) {
  const config = mediaConfig()
  return {
    audioBytes: row.audioBytes,
    audioMime: row.audioMime,
    audioUrl: row.audioFile && config ? signedMediaGetPath(config.secret, row.audioFile, now + MEDIA_URL_TTL_MS) : null,
    date: row.date,
    durationSec: row.durationSec,
    id: row.id,
    notes: row.notes,
    title: row.title,
  }
}

export function meetingAccessAllowed(isAdmin: boolean, isMember: boolean): boolean {
  return isAdmin || isMember
}

function requireMemberOrAdmin(signer: string) {
  return Effect.gen(function* () {
    const admin = isAdminAddress(signer)
    const member = admin
      ? []
      : yield* withDb((db) => db.select({ id: users.id }).from(users).where(addressLinkedToUser(signer)))
    if (!meetingAccessAllowed(admin, !!member[0])) return yield* Effect.fail(new AuthForbidden({ address: signer }))
  })
}

export const handleMeetings = () =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    return yield* withDegraded(
      Effect.gen(function* () {
        yield* requireMemberOrAdmin(signer)
        const rows = yield* withDb((db) => db.select().from(meetings).orderBy(desc(meetings.date), desc(meetings.id)))
        const supabase = mediaConfig()?.supabase
        if (supabase) writeMeetingsSnapshot(supabase, rows)
        return rows.map((row) => toMeeting(row))
      }),
      (dbError) => degradedMeetings(signer, dbError),
    )
  })

/* Database-less reconstruction: objects are listed straight off the Supabase
 * bucket and metadata comes from the write-through snapshot object when one
 * exists, else from the committed seed — strict keys and archived
 * `FiMs Meeting <date>` names both resolve without any guessing. The audio
 * URL is a direct signed download URL: the same-origin /media redirect only
 * accepts strict keys, which the archived copies do not use. */
type DegradedMeeting = {
  audioBytes: number | null
  audioMime: string | null
  audioUrl: string | null
  date: string
  durationSec: number | null
  id: number
  notes: string
  title: string
}

function degradedMeetings(signer: string, dbError: DatabaseError) {
  return Effect.gen(function* () {
    const config = mediaConfig()
    // No object storage configured → there is nothing to reconstruct from;
    // surface the original database failure instead of a misleading empty list.
    if (!config?.supabase) return yield* Effect.fail(dbError)
    const allowed = isAdminAddress(signer) || (yield* Effect.promise(() => sheetMemberAddresses())).has(signer)
    if (!allowed) return yield* Effect.fail(new AuthForbidden({ address: signer }))
    const supabase = config.supabase
    const [scanned, snapshot] = yield* Effect.promise(() =>
      Promise.all([scanMeetingAudioFiles(supabase), readMeetingsSnapshot(supabase)]),
    )
    const signAll = (entries: Array<{ audioFile: string }>) =>
      Effect.promise(() =>
        Promise.all(entries.map((e) => supabaseSignDownload(supabase, e.audioFile, MEDIA_DOWNLOAD_SIGN_TTL_SEC))),
      )

    const strictRe = /^meeting-(\d+)-[0-9a-f]{16}\.[a-z0-9]+$/
    if (snapshot) {
      const present = new Set(scanned.map((s) => s.file))
      const rows = snapshot.filter((row) => row.audioFile && present.has(row.audioFile))
      const signed = yield* signAll(rows.map((row) => ({ audioFile: row.audioFile as string })))
      return rows.map(
        (row, i): DegradedMeeting => ({
          audioBytes: row.audioBytes,
          audioMime: row.audioMime,
          audioUrl: signed[i] ?? null,
          date: row.date,
          durationSec: row.durationSec,
          id: row.id,
          notes: row.notes,
          title: row.title,
        }),
      )
    }

    const signed = yield* signAll(scanned.map((s) => ({ audioFile: s.file })))
    return scanned.map((audio, i): DegradedMeeting => {
      const strict = strictRe.exec(audio.file)
      const meta = matchSeedByDate(audio.file)
      return {
        audioBytes: audio.bytes || null,
        audioMime: audio.file.endsWith('.mp3') ? 'audio/mpeg' : 'audio/mp4',
        audioUrl: signed[i] ?? null,
        date: meta?.date ?? (audio.mtime || '').slice(0, 10),
        durationSec: meta?.durationSec ?? null,
        id: strict ? Number(strict[1]) : 0 - i,
        notes: meta?.notes ?? '',
        title: meta?.title ?? 'Réunion FiMs',
      }
    })
  })
}

export const handleCreateMeeting = ({ payload }: { payload: Schema.Schema.Type<typeof CreateMeetingBody> }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    const rows = yield* withDb((db) =>
      db
        .insert(meetings)
        .values({ date: payload.date, notes: payload.notes ?? '', title: payload.title })
        .returning(),
    )
    const created = rows[0]
    if (!created) return yield* Effect.fail(insertFailed())
    yield* auditAdmin(signer, 'create_meeting', String(created.id), payload)
    return toMeeting(created)
  })

export const handleUpdateMeeting = ({
  path,
  payload,
}: {
  path: { id: number }
  payload: Schema.Schema.Type<typeof UpdateMeetingBody>
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    const rows = yield* withDb((db) =>
      db
        .update(meetings)
        .set({ ...payload, updatedAt: new Date() })
        .where(eq(meetings.id, path.id))
        .returning(),
    )
    const updated = rows[0]
    if (!updated) return yield* Effect.fail(notFound(`meeting ${path.id}`))
    yield* auditAdmin(signer, 'update_meeting', String(updated.id), payload)
    return toMeeting(updated)
  })

export const handleDeleteMeeting = ({ path }: { path: { id: number } }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    const rows = yield* withDb((db) => db.delete(meetings).where(eq(meetings.id, path.id)).returning())
    const deleted = rows[0]
    if (!deleted) return yield* Effect.fail(notFound(`meeting ${path.id}`))
    yield* deleteMeetingAudioFileEffect(deleted.audioFile)
    yield* auditAdmin(signer, 'delete_meeting', String(path.id), { title: deleted.title })
    return `deleted meeting ${path.id}`
  })

// File deletion must never turn an already-correct DELETE into a 500: the row
// is gone, the volume file is best-effort cleanup.
const deleteMeetingAudioFileEffect = (file: string | null) =>
  Effect.tryPromise({
    catch: () => new Error('audio cleanup failed'),
    try: () => deleteMeetingAudioFile(file),
  }).pipe(Effect.orElseSucceed(() => undefined))

export const handleMeetingUploadUrl = ({
  path,
  payload,
}: {
  path: { id: number }
  payload: Schema.Schema.Type<typeof MeetingUploadUrlBody>
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    const config = mediaConfig()
    if (!config) return yield* Effect.fail(new MediaUnavailable({ reason: 'media storage not configured' }))
    const ext = meetingAudioExtension(payload.mime)
    if (!ext) return yield* Effect.fail(new BadRequest({ reason: 'unsupported audio mime type' }))
    if (!Number.isSafeInteger(payload.bytes) || payload.bytes > MEDIA_MAX_BYTES) {
      return yield* Effect.fail(new BadRequest({ reason: 'audio file exceeds 300 MB' }))
    }
    const rows = yield* withDb((db) =>
      db.select({ id: meetings.id }).from(meetings).where(eq(meetings.id, path.id)).orderBy(asc(meetings.id)),
    )
    if (!rows[0]) return yield* Effect.fail(notFound(`meeting ${path.id}`))
    if (!config.supabase) return yield* Effect.fail(new MediaUnavailable({ reason: 'media storage not configured' }))
    const supabase = config.supabase
    const file = generateMeetingFileKey(path.id, ext)
    const uploadUrl = yield* Effect.tryPromise({
      catch: () => new MediaUnavailable({ reason: 'media storage unreachable' }),
      try: () => supabaseCreateUploadUrl(supabase, file),
    })
    if (!uploadUrl) return yield* Effect.fail(new MediaUnavailable({ reason: 'could not create the upload url' }))
    const expiresAt = Date.now() + MEDIA_UPLOAD_MAX_AGE_MS
    yield* auditAdmin(signer, 'meeting_upload_url', String(path.id), { bytes: payload.bytes, mime: payload.mime })
    return { expiresAt, file, uploadUrl }
  })

// The bytes are already in the bucket when this lands — the server stats the
// object (existence + exact size) before pointing the meeting row at it, so a
// partial or abandoned upload never produces a broken audio entry. The key
// must embed THIS meeting's id: one meeting's upload cannot be confirmed onto
// another row.
export const handleMeetingUploadComplete = ({
  path,
  payload,
}: {
  path: { id: number }
  payload: Schema.Schema.Type<typeof MeetingUploadCompleteBody>
}) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const signer = yield* verifyWalletRequest(request)
    yield* requireAdmin(signer)
    const config = mediaConfig()
    if (!config?.supabase) return yield* Effect.fail(new MediaUnavailable({ reason: 'media storage not configured' }))
    const supabase = config.supabase
    if (meetingFileKeyOwner(payload.file) !== path.id) {
      return yield* Effect.fail(new BadRequest({ reason: 'file key does not belong to this meeting' }))
    }
    if (meetingAudioExtension(payload.mime) !== `.${payload.file.split('.').pop()}`) {
      return yield* Effect.fail(new BadRequest({ reason: 'mime type does not match the file extension' }))
    }
    const size = yield* Effect.tryPromise({
      catch: () => new MediaUnavailable({ reason: 'media storage unreachable' }),
      try: () => supabaseObjectSize(supabase, payload.file),
    })
    if (size == null) return yield* Effect.fail(notFound('uploaded object'))
    if (size !== payload.bytes) {
      return yield* Effect.fail(new BadRequest({ reason: 'uploaded size does not match the declared bytes' }))
    }
    const recorded = yield* withDb((db) =>
      recordMeetingAudio(db, path.id, {
        bytes: payload.bytes,
        file: payload.file,
        mime: payload.mime,
        sha256: payload.sha256,
      }),
    )
    if (!recorded) return yield* Effect.fail(notFound(`meeting ${path.id}`))
    yield* auditAdmin(signer, 'meeting_upload_complete', String(path.id), { bytes: payload.bytes, file: payload.file })
    const rows = yield* withDb((db) => db.select().from(meetings).where(eq(meetings.id, path.id)))
    const updated = rows[0]
    if (!updated) return yield* Effect.fail(notFound(`meeting ${path.id}`))
    return toMeeting(updated)
  })
