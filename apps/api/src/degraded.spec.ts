// cspell:ignore Cumulvalue Paclone
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isInfraDbError,
  issueStatelessSession,
  sheetCacheClear,
  sheetMembers,
  sheetPrices,
  sheetTokens,
  sheetTransactions,
  sheetUserHistoric,
  verifyStatelessSession,
} from './degraded.js'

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

const sheetResponse = (values: unknown[][]) =>
  new Response(JSON.stringify({ values }), { headers: { 'content-type': 'application/json' }, status: 200 })

describe('sheetMembers parsing', () => {
  beforeEach(() => {
    process.env['GOOGLE_SPREADSHEET_ID'] = 'test-sheet'
    process.env['GOOGLE_API_KEY'] = 'test-key'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  describe('expected behavior', () => {
    it('should parse invested profit and yearly yield from the extra columns', async () => {
      // ARRANGE
      expect.assertions(4)
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            [
              'Id',
              'Name',
              'Address',
              'Public',
              'FSOL',
              'FiMs',
              'FLiP',
              'Total',
              'Invested',
              'Profit',
              'Ratio',
              'Yield',
            ],
            [
              '3',
              'Paclone',
              '7mcmWmVbCpFcVCL5Ef5T7oQsLSbmDV5sCVsGcT1p2RiF',
              'true',
              '1',
              '2',
              '3',
              '800.71',
              '715',
              '85.71',
              '0.12',
              '0.0198',
            ],
          ]),
        ),
      )

      // ACT
      const result = await sheetMembers()

      // ASSERT
      expect(result[0]?.invested).toBe(715)
      expect(result[0]?.profitValue).toBe(85.71)
      expect(result[0]?.yearlyYield).toBe(0.0198)
      expect(result[0]?.total).toBe(800.71)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    it('should report null for blank or non-numeric extra columns', async () => {
      // ARRANGE
      expect.assertions(3)
      vi.useFakeTimers()
      // The sheet fetch cache is keyed by tab+range with a 5-minute TTL —
      // jump past it so this test cannot read the previous test's payload.
      vi.setSystemTime(new Date('2026-01-01T01:00:00Z'))
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Id', 'Name'],
            ['4', 'Blank', 'addr', 'true', '0', '0', '0', '10', '', 'abc', '', ''],
          ]),
        ),
      )

      // ACT
      const result = await sheetMembers()

      // ASSERT
      expect(result[0]?.invested).toBeNull()
      expect(result[0]?.profitValue).toBeNull()
      expect(result[0]?.yearlyYield).toBeNull()
    })
  })
})

describe('sheetUserHistoric', () => {
  beforeEach(() => {
    process.env['GOOGLE_SPREADSHEET_ID'] = 'test-sheet'
    process.env['GOOGLE_API_KEY'] = 'test-key'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should convert serial dates and sort points ascending', async () => {
      // ARRANGE
      expect.assertions(5)
      // Google serial 45658 = 2025-01-01, 45657 = 2024-12-31; rows newest-first.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['45658', '', '700', '', '', '', '', '', '800'],
            ['45657', '', '650', '', '', '', '', '', '640'],
          ]),
        ),
      )

      // ACT
      const result = await sheetUserHistoric(3)

      // ASSERT
      expect(result).toHaveLength(2)
      expect(result[0]?.date.toISOString()).toBe('2024-12-31T00:00:00.000Z')
      expect(result[1]?.date.toISOString()).toBe('2025-01-01T00:00:00.000Z')
      expect(result[0]?.invested).toBe(650)
      expect(result[1]?.total).toBe(800)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should return an empty array when the tab fetch fails', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 404 })),
      )

      // ACT
      const result = await sheetUserHistoric(99)

      // ASSERT
      expect(result).toEqual([])
    })

    it('should skip rows without a valid serial date', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Date', '', 'Cumulvalue'],
            ['45658', '', '700', '', '', '', '', '', '800'],
          ]),
        ),
      )

      // ACT
      const result = await sheetUserHistoric(7)

      // ASSERT
      expect(result).toHaveLength(1)
    })
  })
})

describe('sheetTokens parsing', () => {
  beforeEach(() => {
    process.env['GOOGLE_SPREADSHEET_ID'] = 'test-sheet'
    process.env['GOOGLE_API_KEY'] = 'test-key'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  describe('expected behavior', () => {
    it('should parse address price volatility and metadata columns keeping zero values', async () => {
      // ARRANGE
      expect.assertions(7)
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-02-01T00:00:00Z'))
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Token', 'Name', 'Mint', 'Value', 'Yearly', 'Inception', 'Price', 'Duration', 'Volatility', 'Description'],
            [
              'FiMs',
              'FiMs Token',
              'D84wZMJRoievKkRaquXXrYSMuU5mA46RznCSrJ9HSK1u',
              '1.2',
              '0.0198',
              '0.5',
              '0.8',
              '365',
              '0',
              'The fund token',
            ],
          ]),
        ),
      )

      // ACT
      const result = await sheetTokens()

      // ASSERT
      expect(result[0]?.address).toBe('D84wZMJRoievKkRaquXXrYSMuU5mA46RznCSrJ9HSK1u')
      expect(result[0]?.value).toBe(1.2)
      expect(result[0]?.volatility).toBe(0)
      expect(result[0]?.inceptionPrice).toBe(0.8)
      expect(result[0]?.duration).toBe(365)
      expect(result[0]?.description).toBe('The fund token')
      expect(result[0]?.yearlyYield).toBe(0.0198)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    it('should report null for blank or non-numeric optional columns', async () => {
      // ARRANGE
      expect.assertions(5)
      vi.useFakeTimers()
      // The sheet fetch cache is keyed by tab+range with a 5-minute TTL —
      // jump past it so this test cannot read the previous test's payload.
      vi.setSystemTime(new Date('2026-02-01T01:00:00Z'))
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => sheetResponse([['Token'], ['SOL', 'Solana', '', 'abc', '', '', '', '', '', '']])),
      )

      // ACT
      const result = await sheetTokens()

      // ASSERT
      expect(result[0]?.address).toBeNull()
      expect(result[0]?.value).toBeNull()
      expect(result[0]?.volatility).toBeNull()
      expect(result[0]?.inceptionPrice).toBeNull()
      expect(result[0]?.description).toBeNull()
    })
  })
})

describe('sheetPrices', () => {
  beforeEach(() => {
    process.env['GOOGLE_SPREADSHEET_ID'] = 'test-sheet'
    process.env['GOOGLE_API_KEY'] = 'test-key'
    sheetCacheClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should expand newest-first rows into ascending dated points per token column', async () => {
      // ARRANGE
      expect.assertions(6)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Date', 'FiMs Token (FiMs)', 'EUR to USD (EURC)'],
            ['45658', '1.2', '1.08'],
            ['45657', '1.1', '1.07'],
          ]),
        ),
      )

      // ACT
      const result = await sheetPrices()

      // ASSERT
      expect(result).toHaveLength(4)
      expect(result[0]?.date.toISOString()).toBe('2024-12-31T00:00:00.000Z')
      expect(result[0]?.token).toBe('EUR to USD (EURC)')
      expect(result[0]?.price).toBe(1.07)
      expect(result[3]?.token).toBe('FiMs Token (FiMs)')
      expect(result[3]?.price).toBe(1.2)
    })

    it('should filter by token and skip blank, NaN and non-positive prices', async () => {
      // ARRANGE
      expect.assertions(2)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Date', 'FiMs Token (FiMs)', 'EUR to USD (EURC)'],
            ['45658', 'abc', '1.08'],
            ['45657', '0', ''],
            ['45656', '1.1', '-2'],
          ]),
        ),
      )

      // ACT
      const result = await sheetPrices('FiMs Token (FiMs)')

      // ASSERT
      expect(result).toHaveLength(1)
      expect(result[0]?.price).toBe(1.1)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should return an empty array when the sheet fetch fails', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 500 })),
      )

      // ACT
      const result = await sheetPrices()

      // ASSERT
      expect(result).toEqual([])
    })
  })
})

describe('sheetTransactions', () => {
  beforeEach(() => {
    process.env['GOOGLE_SPREADSHEET_ID'] = 'test-sheet'
    process.env['GOOGLE_API_KEY'] = 'test-key'
    sheetCacheClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should parse the v1 tab shape keeping the newest-first ordering', async () => {
      // ARRANGE
      expect.assertions(7)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Id', 'Date', 'Userid', 'Address', 'Movement', 'Cost', 'Token', 'Amount'],
            ['383', '2026-10-08T00:00:00.000Z', '13', 'addrA', '0', '0', 'FiMs', '-8.5'],
            ['382', '2026-10-07T00:00:00.000Z', '9', 'addrB', '277.775', '-0.18', 'ZEC', '0.233'],
          ]),
        ),
      )

      // ACT
      const result = await sheetTransactions()

      // ASSERT
      expect(result).toHaveLength(2)
      expect(result[0]?.id).toBe(383)
      expect(result[0]?.userId).toBe(13)
      expect(result[0]?.amount).toBe('-8.5')
      expect(result[0]?.movement).toBe(0)
      expect(result[1]?.cost).toBe(-0.18)
      expect(result[0]?.type).toBeNull()
    })

    it('should keep a zero movement and null a blank token or amount', async () => {
      // ARRANGE
      expect.assertions(3)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Id', 'Date', 'Userid', 'Address', 'Movement', 'Cost', 'Token', 'Amount'],
            ['1', '2026-01-01T00:00:00.000Z', '3', 'addrA', '0', '0', '', ''],
          ]),
        ),
      )

      // ACT
      const result = await sheetTransactions()

      // ASSERT
      expect(result).toHaveLength(1)
      expect(result[0]?.token).toBeNull()
      expect(result[0]?.amount).toBeNull()
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should return an empty array when the tab fetch fails', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 404 })),
      )

      // ACT
      const result = await sheetTransactions()

      // ASSERT
      expect(result).toEqual([])
    })

    it('should skip rows without a valid id or date', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          sheetResponse([
            ['Id', 'Date', 'Userid', 'Address', 'Movement', 'Cost', 'Token', 'Amount'],
            ['abc', '2026-01-01T00:00:00.000Z', '3', 'addrA', '1', '0', 'FiMs', '1'],
            ['2', 'not-a-date', '3', 'addrA', '1', '0', 'FiMs', '1'],
            ['3', '2026-01-01T00:00:00.000Z', '3', 'addrA', '1', '0', 'FiMs', '1'],
          ]),
        ),
      )

      // ACT
      const result = await sheetTransactions()

      // ASSERT
      expect(result).toHaveLength(1)
    })
  })
})
