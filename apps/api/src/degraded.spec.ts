import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isInfraDbError, issueStatelessSession, verifyStatelessSession } from './degraded.js'

describe('isInfraDbError', () => {
  describe('expected behavior', () => {
    it('should detect a quota error nested behind the drizzle wrapper', () => {
      // ARRANGE
      expect.assertions(1)
      const driver = new Error(
        'Server error (HTTP status 402): {"message":"Your account or project has exceeded the quota. Upgrade your plan to increase limits."}',
      )
      const drizzle = new Error('Failed query: select 1\nparams: ', { cause: driver })

      // ACT
      const result = isInfraDbError(drizzle)

      // ASSERT
      expect(result).toBe(true)
    })

    it('should detect connection errors at any depth of the cause chain', () => {
      // ARRANGE
      expect.assertions(1)
      const leaf = new Error('connect ECONNREFUSED 127.0.0.1:5432')
      const mid = new Error('socket hang up placeholder'.replace('placeholder', ''), { cause: leaf })
      const wrapped = new Error('Failed query: select 1', { cause: mid })

      // ACT
      const result = isInfraDbError(wrapped)

      // ASSERT
      expect(result).toBe(true)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should not flag a logic error as an outage', () => {
      // ARRANGE
      expect.assertions(1)
      const logic = new Error('Failed query: insert into users\nparams: duplicate key value violates unique constraint')

      // ACT
      const result = isInfraDbError(logic)

      // ASSERT
      expect(result).toBe(false)
    })

    it('should survive a cyclic cause chain', () => {
      // ARRANGE
      expect.assertions(1)
      const cyclic = new Error('weird') as Error & { cause?: unknown }
      cyclic.cause = cyclic

      // ACT
      const result = isInfraDbError(cyclic)

      // ASSERT
      expect(result).toBe(false)
    })
  })
})

describe('stateless degraded sessions', () => {
  describe('expected behavior', () => {
    it('should round-trip a token when the media secret is set', () => {
      // ARRANGE
      expect.assertions(2)
      process.env['FIMS_MEDIA_SECRET'] = 'a'.repeat(64)
      const address = 'GyU9ZpTL3ce8kfS6XSpoiXaiiGb9svJfFEWer33SMmPS'
      const issued = issueStatelessSession(address)

      // ACT
      const result = issued ? verifyStatelessSession(issued.token) : null

      // ASSERT
      expect(issued).not.toBeNull()
      expect(result).toBe(address)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject a tampered token', () => {
      // ARRANGE
      expect.assertions(1)
      process.env['FIMS_MEDIA_SECRET'] = 'a'.repeat(64)
      const address = 'GyU9ZpTL3ce8kfS6XSpoiXaiiGb9svJfFEWer33SMmPS'
      const issued = issueStatelessSession(address)
      const tampered = `${issued?.token.slice(0, -2)}00`

      // ACT
      const result = verifyStatelessSession(tampered)

      // ASSERT
      expect(result).toBeNull()
    })

    it('should mint nothing when the secret is missing or too short', () => {
      // ARRANGE
      expect.assertions(1)
      process.env['FIMS_MEDIA_SECRET'] = 'short'

      // ACT
      const result = issueStatelessSession('GyU9ZpTL3ce8kfS6XSpoiXaiiGb9svJfFEWer33SMmPS')

      // ASSERT
      expect(result).toBeNull()
    })
  })
})
