import { HttpServerRequest } from '@effect/platform'
import { asc, desc, eq } from 'drizzle-orm'
import { Effect, type Schema } from 'effect'
import { meetings, users } from '../../../db/schema.js'
import { withDb } from '../../../db/service.js'
import {
  deleteMeetingAudioFile,
  MEDIA_MAX_BYTES,
  MEDIA_UPLOAD_MAX_AGE_MS,
  mediaConfig,
  meetingAudioExtension,
  signedMediaGetPath,
  signedMediaPutPath,
} from '../../../media.js'
import { AuthForbidden, isAdminAddress, requireAdmin, verifyWalletRequest } from '../../../services/auth/service.js'
import type { CreateMeetingBody, MeetingUploadUrlBody, UpdateMeetingBody } from '../api.js'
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
    yield* requireMemberOrAdmin(signer)
    const rows = yield* withDb((db) => db.select().from(meetings).orderBy(desc(meetings.date), desc(meetings.id)))
    return rows.map((row) => toMeeting(row))
  })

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
    const expiresAt = Date.now() + MEDIA_UPLOAD_MAX_AGE_MS
    yield* auditAdmin(signer, 'meeting_upload_url', String(path.id), { bytes: payload.bytes, mime: payload.mime })
    return { expiresAt, uploadUrl: signedMediaPutPath(config.secret, path.id, payload.mime, expiresAt) }
  })
