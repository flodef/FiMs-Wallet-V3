import { describe, expect, it } from 'vitest'
import type { FimsTransaction } from '../src/fims-api.ts'
import { withdrawalDonationSuggestion } from '../src/fims-feature-admin.tsx'

const tx = (input: Partial<FimsTransaction>): FimsTransaction =>
  ({
    address: 'member',
    amount: null,
    cost: 0,
    createdAt: '2026-01-01T00:00:00Z',
    date: '2026-01-01T00:00:00Z',
    donationAmount: null,
    donationTarget: null,
    id: 1,
    movement: 0,
    signature: null,
    token: 'FiMs',
    type: 'deposit',
    userId: 1,
    ...input,
  }) as FimsTransaction

describe('withdrawal-donation-suggestion', () => {
  describe('expected behavior', () => {
    it('should suggest the tontine share in units at the withdrawal price', () => {
      // ARRANGE — 100 FiMs bought for 800 € (PRU 8 €), withdrawn at 9 €.
      expect.assertions(3)
      const rows = [tx({ amount: '100', movement: 800 })]
      const draft = { amount: '-100', cost: '0', movement: '-900', token: 'FiMs', type: 'withdrawal' as const }

      // ACT
      const result = withdrawalDonationSuggestion(rows, draft)

      // ASSERT — gain 100 €, tontine share 10 € = 10/9 FiMs.
      expect(result?.gainEur).toBeCloseTo(100)
      expect(result?.pruEur).toBeCloseTo(8)
      expect(result?.donationUnits).toBeCloseTo(10 / 9)
    })

    it('should not suggest a donation when the withdrawal realizes no gain', () => {
      // ARRANGE
      expect.assertions(1)
      const rows = [tx({ amount: '100', movement: 900 })]
      const draft = { amount: '-100', cost: '0', movement: '-900', token: 'FiMs', type: 'withdrawal' as const }

      // ACT
      const result = withdrawalDonationSuggestion(rows, draft)

      // ASSERT
      expect(result).toBeNull()
    })
  })
})
