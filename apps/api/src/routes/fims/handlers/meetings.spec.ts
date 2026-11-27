import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meetingAccessAllowed } from './meetings.js'

describe('meetingAccessAllowed', () => {
  describe('expected behavior', () => {
    it('should allow members and admins to read meetings', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = meetingAccessAllowed(false, true)
      const result1 = meetingAccessAllowed(true, false)

      // ASSERT
      expect(result).toBe(true)
      expect(result1).toBe(true)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject a signed non member who is not an admin', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = meetingAccessAllowed(false, false)

      // ASSERT
      expect(result).toBe(false)
    })
  })
})
