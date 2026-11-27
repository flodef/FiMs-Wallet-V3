import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isShellNavLinkActive } from '../src/ui/shell-nav.ts'

describe('shell-nav', () => {
  describe('expected behavior', () => {
    it('should not highlight the FiMs hub on dedicated FiMs sections', () => {
      // ARRANGE
      expect.assertions(5)

      // ACT
      const result = isShellNavLinkActive('/fims/account', '/fims/account')
      const result1 = isShellNavLinkActive('/fims/account', '/fims')
      const result2 = isShellNavLinkActive('/fims/tontine', '/fims')
      const result3 = isShellNavLinkActive('/fims/community', '/fims')
      const result4 = isShellNavLinkActive('/fims/swap', '/fims')

      // ASSERT
      expect(result).toBe(true)
      expect(result1).toBe(false)
      expect(result2).toBe(true)
      expect(result3).toBe(false)
      expect(result4).toBe(false)
    })

    it('should not highlight portfolio on the activity tab', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = isShellNavLinkActive('/portfolio/activity', '/portfolio')
      const result1 = isShellNavLinkActive('/portfolio/activity', '/portfolio/activity')

      // ASSERT
      expect(result).toBe(false)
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

    it('should not highlight navigation entries for an unrelated path', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = isShellNavLinkActive('/settings', '/fims')
      const result1 = isShellNavLinkActive('/settings', '/portfolio')

      // ASSERT
      expect(result).toBe(false)
      expect(result1).toBe(false)
    })
  })
})
