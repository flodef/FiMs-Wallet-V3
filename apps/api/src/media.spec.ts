// cspell:ignore nothex
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isValidMeetingFile,
  mediaConfig,
  meetingAudioExtension,
  parseByteRange,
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
