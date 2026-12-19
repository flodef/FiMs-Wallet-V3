// cspell:ignore nothex
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  generateMeetingFileKey,
  isValidMeetingFile,
  mediaConfig,
  meetingAudioExtension,
  meetingFileKeyOwner,
  parseByteRange,
  serveMeetingMediaRedirect,
  signedMediaGetPath,
  signMediaGet,
  signMediaPut,
  verifyMediaGet,
  verifyMediaPut,
} from './media.js'

const secret = '0123456789abcdef0123456789abcdef'

describe('media signing', () => {
  describe('expected behavior', () => {
    it('should sign and verify a media get URL when unmodified', () => {
      // ARRANGE
      expect.assertions(3)
      const exp = 2_000_000

      // ACT
      const result = signMediaGet(secret, 'meeting-1-0123456789abcdef.ogg', exp)

      // ASSERT
      expect(result).toMatch(/^[0-9a-f]{64}$/)
      expect(verifyMediaGet(secret, 'meeting-1-0123456789abcdef.ogg', exp, result, 1_999_999)).toBe(true)
      expect(signedMediaGetPath(secret, 'meeting-1-0123456789abcdef.ogg', exp)).toContain(`sig=${result}`)
    })

    it('should sign and verify a media put URL inside the upload window', () => {
      // ARRANGE
      expect.assertions(2)
      const now = 10_000
      const exp = now + 15 * 60 * 1000

      // ACT
      const result = signMediaPut(secret, 7, 'audio/ogg', exp)

      // ASSERT
      expect(result).toMatch(/^[0-9a-f]{64}$/)
      expect(verifyMediaPut(secret, 7, 'audio/ogg', exp, result, now)).toBe(true)
    })

    it('should expose config and mime extensions when configured correctly', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = mediaConfig({ FIMS_MEDIA_DIR: '/data/media', FIMS_MEDIA_SECRET: secret })

      // ASSERT
      expect(result).toEqual({ dir: '/data/media', secret })
      expect(meetingAudioExtension('audio/x-m4a')).toBe('.m4a')
      expect(isValidMeetingFile('meeting-12-0123456789abcdef.webm')).toBe(true)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject expired tampered and cross-resource signatures', () => {
      // ARRANGE
      expect.assertions(5)
      const exp = 2_000_000
      const sig = signMediaGet(secret, 'meeting-1-0123456789abcdef.ogg', exp)

      // ACT
      const result = verifyMediaGet(secret, 'meeting-1-0123456789abcdef.ogg', exp, sig, exp)

      // ASSERT
      expect(result).toBe(false)
      expect(verifyMediaGet(secret, 'meeting-2-0123456789abcdef.ogg', exp, sig, 1)).toBe(false)
      expect(verifyMediaGet(secret, 'meeting-1-0123456789abcdef.ogg', exp + 1, sig, 1)).toBe(false)
      expect(verifyMediaGet(secret, 'meeting-1-0123456789abcdef.ogg', exp, sig.replace(/^./, '0'), 1)).toBe(false)
      expect(verifyMediaPut(secret, 7, 'audio/ogg', exp, sig, 1)).toBe(false)
    })

    it('should reject invalid configuration mime types and file names', () => {
      // ARRANGE
      expect.assertions(7)

      // ACT
      const result = mediaConfig({ FIMS_MEDIA_DIR: '/data/media', FIMS_MEDIA_SECRET: 'short' })

      // ASSERT
      expect(result).toBeNull()
      expect(mediaConfig({})).toBeNull()
      expect(meetingAudioExtension('video/mp4')).toBeNull()
      expect(isValidMeetingFile('../meeting-1-0123456789abcdef.ogg')).toBe(false)
      expect(isValidMeetingFile('meeting-1-nothex16chars.ogg')).toBe(false)
      expect(isValidMeetingFile('meeting-1-0123456789abcdef.exe')).toBe(false)
      expect(isValidMeetingFile('meeting-0-0123456789abcdef.ogg')).toBe(false)
    })
  })
})

describe('parseByteRange', () => {
  describe('expected behavior', () => {
    it('should parse explicit open ended and suffix byte ranges', () => {
      // ARRANGE
      expect.assertions(4)

      // ACT
      const result = parseByteRange('bytes=10-19', 100)
      const result1 = parseByteRange('bytes=90-', 100)
      const result2 = parseByteRange('bytes=-20', 100)

      // ASSERT
      expect(result).toEqual({ end: 19, start: 10 })
      expect(result1).toEqual({ end: 99, start: 90 })
      expect(result2).toEqual({ end: 99, start: 80 })
      expect(parseByteRange(null, 100)).toBeUndefined()
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject malformed inverted and unsatisfiable ranges', () => {
      // ARRANGE
      expect.assertions(5)

      // ACT & ASSERT
      expect(parseByteRange('items=0-1', 100)).toBeNull()
      expect(parseByteRange('bytes=20-10', 100)).toBeNull()
      expect(parseByteRange('bytes=100-', 100)).toBeNull()
      expect(parseByteRange('bytes=-0', 100)).toBeNull()
      expect(parseByteRange('bytes=0-1,4-5', 100)).toBeNull()
    })
  })
})

describe('supabase backend', () => {
  const envBackup: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ['FIMS_MEDIA_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'FIMS_MEDIA_DIR']) {
      envBackup[key] = process.env[key]
    }
    process.env['FIMS_MEDIA_SECRET'] = secret
    process.env['SUPABASE_URL'] = 'https://project.supabase.co/'
    process.env['SUPABASE_SERVICE_ROLE_KEY'] = 'service-key'
    delete process.env['FIMS_MEDIA_DIR']
  })

  afterEach(() => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('expected behavior', () => {
    it('should build a supabase-only media config and normalize the url', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = mediaConfig()

      // ASSERT
      expect(result).toEqual({
        dir: undefined,
        secret,
        supabase: { bucket: 'fims-meetings', key: 'service-key', url: 'https://project.supabase.co' },
      })
      expect(
        mediaConfig({ FIMS_MEDIA_SECRET: secret, SUPABASE_SERVICE_ROLE_KEY: 'k', SUPABASE_URL: 'https://x.co' })?.dir,
      ).toBeUndefined()
    })

    it('should generate file keys that roundtrip their meeting id', () => {
      // ARRANGE
      expect.assertions(4)

      // ACT
      const result = generateMeetingFileKey(42, '.m4a')

      // ASSERT
      expect(result).toMatch(/^meeting-42-[0-9a-f]{16}\.m4a$/)
      expect(isValidMeetingFile(result)).toBe(true)
      expect(meetingFileKeyOwner(result)).toBe(42)
      expect(generateMeetingFileKey(42, '.m4a')).not.toBe(result)
    })

    it('should redirect a valid signed get to the supabase signed url', async () => {
      // ARRANGE
      expect.assertions(2)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          json: async () => ({ signedURL: '/object/sign/fims-meetings/meeting-1-0123456789abcdef.ogg?token=abc' }),
          ok: true,
        })),
      )
      const exp = Date.now() + 60_000
      const file = 'meeting-1-0123456789abcdef.ogg'
      const sig = signMediaGet(secret, file, exp)

      // ACT
      const result = await serveMeetingMediaRedirect(file, exp, sig)

      // ASSERT
      expect(result.status).toBe(302)
      expect(result).toMatchObject({
        location:
          'https://project.supabase.co/storage/v1/object/sign/fims-meetings/meeting-1-0123456789abcdef.ogg?token=abc',
      })
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    it('should reject unsigned malformed and missing media requests', async () => {
      // ARRANGE
      expect.assertions(4)
      const file = 'meeting-1-0123456789abcdef.ogg'
      const exp = Date.now() + 60_000

      // ACT
      const result = await serveMeetingMediaRedirect(file, exp, 'bad-signature')
      const result1 = await serveMeetingMediaRedirect('../etc/passwd', exp, 'x'.repeat(64))
      const result2 = meetingFileKeyOwner('not-a-key')

      // ASSERT
      expect(result).toEqual({ error: 'invalid media signature', status: 403 })
      expect(result1.status).toBe(404)
      expect(result2).toBeNull()
      expect(meetingFileKeyOwner('meeting-0-0123456789abcdef.ogg')).toBeNull()
    })

    it('should answer 404 when the object does not exist in storage', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false })),
      )
      const exp = Date.now() + 60_000
      const file = 'meeting-1-0123456789abcdef.ogg'
      const sig = signMediaGet(secret, file, exp)

      // ACT
      const result = await serveMeetingMediaRedirect(file, exp, sig)

      // ASSERT
      expect(result).toEqual({ error: 'not found', status: 404 })
    })
  })
})
