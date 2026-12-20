import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backingUnitsForPosition, parseDepositedUnits, parseExchangeRate } from './kamino-position.js'

const RESERVE = 'ESCkPWKHmgNE7Msf77n9yzqJd5kQVWWGy3o5Mgxhvavp'
const OTHER_RESERVE = 'JBmLCoKqjdKSStK45onRqe6U6sxVgSpdXoeXe4h7NwJw'

function obligationWith(deposits: { depositReserve: string; depositedAmount: string }[]) {
  return { state: { deposits } }
}

describe('parseDepositedUnits', () => {
  describe('expected behavior', () => {
    it('should sum deposits matching the reserve across multiple obligations', () => {
      // ARRANGE
      expect.assertions(1)
      const obligations = [
        obligationWith([
          { depositedAmount: '1000000', depositReserve: RESERVE },
          { depositedAmount: '999999999', depositReserve: OTHER_RESERVE },
          { depositedAmount: '0', depositReserve: '11111111111111111111111111111111' },
        ]),
        obligationWith([{ depositedAmount: '2500000', depositReserve: RESERVE }]),
      ]

      // ACT
      const result = parseDepositedUnits(obligations, RESERVE)

      // ASSERT
      expect(result).toBe(3_500_000n)
    })

    it('should return zero when the wallet has no obligations', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = parseDepositedUnits([], RESERVE)

      // ASSERT
      expect(result).toBe(0n)
    })

    it('should return zero when the response is not an array', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = parseDepositedUnits({ error: 'not found' }, RESERVE)

      // ASSERT
      expect(result).toBe(0n)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should throw when depositedAmount is not an integer string', () => {
      // ARRANGE
      expect.assertions(1)
      const obligations = [obligationWith([{ depositedAmount: '12.5', depositReserve: RESERVE }])]

      // ACT & ASSERT
      expect(() => parseDepositedUnits(obligations, RESERVE)).toThrow()
    })
  })
})

describe('parseExchangeRate', () => {
  describe('expected behavior', () => {
    it('should read the rate of the last history point', () => {
      // ARRANGE
      expect.assertions(1)
      const history = {
        history: [{ metrics: { exchangeRate: '0.91' } }, { metrics: { exchangeRate: '0.9089337114327041' } }],
      }

      // ACT
      const result = parseExchangeRate(history)

      // ASSERT
      expect(result).toBeCloseTo(0.9089337114327041, 12)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should throw when the history is empty', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT & ASSERT
      expect(() => parseExchangeRate({ history: [] })).toThrow()
    })

    it('should throw when the rate is missing or non-positive', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT & ASSERT
      expect(() => parseExchangeRate({ history: [{ metrics: {} }] })).toThrow()
      expect(() => parseExchangeRate({ history: [{ metrics: { exchangeRate: '0' } }] })).toThrow()
    })
  })
})

describe('backingUnitsForPosition', () => {
  describe('expected behavior', () => {
    it('should convert kToken units to backing units at the exchange rate', () => {
      // ARRANGE
      expect.assertions(1)
      // 100 000 kTokens (6 decimals) at 0.9 kToken per USDG → 111 111.111111 USDG
      const kTokenUnits = 100_000_000_000n

      // ACT
      const result = backingUnitsForPosition(kTokenUnits, 0.9)

      // ASSERT
      expect(result).toBe(111_111_111_111n)
    })

    it('should floor the conversion instead of rounding up', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = backingUnitsForPosition(1n, 0.9089337114)

      // ASSERT
      expect(result).toBe(1n) // 1/0.9089… ≈ 1.1 units — floored to 1
    })

    it('should return zero for an empty position', () => {
      // ARRANGE
      expect.assertions(1)

      // ACT
      const result = backingUnitsForPosition(0n, 0.9)

      // ASSERT
      expect(result).toBe(0n)
    })
  })
})
