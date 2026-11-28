import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIMS_TONTINE_ADDRESS, FIMS_TREASURY_ADDRESS } from '../src/fims-constants.ts'
import {
  computePrivacySendSplit,
  FIMS_STRATEGY_PROGRAM_ADDRESS,
  FIMS_STRATEGY_STATE_ADDRESS,
  FIMS_STRATEGY_VAULT_ADDRESS,
  privacyRecipientStatus,
  privacyTransferDecision,
} from '../src/fims-privacy-rules.ts'

describe('fims-privacy-rules', () => {
  describe('expected behavior', () => {
    it('should allow an ordinary recipient', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = privacyRecipientStatus('11111111111111111111111111111111')

      // ASSERT
      expect(result).toBe('ok')
    })

    it('should return a zero split on devnet like public sends', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = computePrivacySendSplit({
        amount: 1_000n,
        avgBuyEur: 1,
        feeRate: 0.002,
        networkType: 'solana:devnet',
        priceEur: 2,
        tontineRate: 0.2,
      })

      // ASSERT
      expect(result.destination).toBe(1_000n)
      expect(result.tontine).toBe(0n)
      expect(result.fee).toBe(0n)
    })

    it('should pass priced mainnet inputs through to the public send split', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = computePrivacySendSplit({
        amount: 1_000n,
        avgBuyEur: 1,
        feeRate: 0.002,
        networkType: 'solana:mainnet',
        priceEur: 2,
        tontineRate: 0.2,
      })

      // ASSERT
      expect(result.tontine).toBe(100n)
      expect(result.fee).toBe(1n)
      expect(result.destination).toBe(899n)
    })

    it('should decide private transfer for a registered recipient', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = privacyTransferDecision(true)
      const result1 = privacyTransferDecision(false)

      // ASSERT
      expect(result).toBe('private-transfer')
      expect(result1).toBe('public-withdrawal')
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should block treasury tontine and strategy recipients', () => {
      // ARRANGE
      expect.assertions(5)

      // ACT
      const result = privacyRecipientStatus(FIMS_TREASURY_ADDRESS)
      const result1 = privacyRecipientStatus(FIMS_TONTINE_ADDRESS)
      const result2 = privacyRecipientStatus(FIMS_STRATEGY_PROGRAM_ADDRESS)
      const result3 = privacyRecipientStatus(FIMS_STRATEGY_VAULT_ADDRESS)
      const result4 = privacyRecipientStatus(FIMS_STRATEGY_STATE_ADDRESS)

      // ASSERT
      expect(result).toBe('blocked')
      expect(result1).toBe('blocked')
      expect(result2).toBe('blocked')
      expect(result3).toBe('blocked')
      expect(result4).toBe('blocked')
    })
  })
})
