import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeBase58, parseMemberDeposit, parseStrategyState, vaultAta } from './strategy-codec'
import {
  issueSharesIx,
  jupiterOperateInstruction,
  kaminoDepositInstruction,
  readStrategyState,
  sanitizeProviderPreInstructions,
  validateKaminoProviderInstruction,
  validateOperateProviderInstruction,
} from './strategy-delegate'

const PK = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (n + i) % 256)
const u64le = (n: bigint) => new Uint8Array(new BigUint64Array([n]).buffer)
const u32le = (n: number) => new Uint8Array(new Uint32Array([n]).buffer)
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}
const vec = (items: Uint8Array[]) => concat(new Uint8Array(new Uint32Array([items.length]).buffer), ...items)

// StrategyConfig: vaultId u64 | positionId u32 | vaultsProgram | positionNftMint
// | collateralMint | borrowMint | stableMint | kamino program/market/reserve
// | shareMint | maxDebt u64
const strategyBytes = () =>
  concat(
    u64le(52n),
    new Uint8Array(new Uint32Array([124]).buffer),
    PK(10),
    PK(11),
    PK(12), // collateral
    PK(13), // borrow
    PK(14), // stable
    new Uint8Array(32), // kamino program = no Kamino leg
    new Uint8Array(32), // kamino market
    new Uint8Array(32), // kamino reserve
    PK(15), // share
    u64le(1_000_000n),
  )

// MintPair: from | to | from_decimals u8 | to_decimals u8 | max_deviation_bps u16 | daily_cap u64
const pairBytes = () => concat(PK(13), PK(14), Uint8Array.of(6, 9, 50, 0), u64le(7_500_000n))

const DISC = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0) // 8-byte anchor discriminator

const stateBytes = () =>
  concat(
    DISC,
    PK(1), // admin
    PK(2), // delegate
    PK(3), // guardian
    PK(4), // treasury
    Uint8Array.of(0), // paused
    vec([PK(20)]), // allowed_programs
    vec([PK(30), PK(31)]), // member_whitelist
    vec([strategyBytes()]),
    vec([pairBytes()]),
    u64le(2_000_000_000n), // daily_cap_lamports
    u64le(500_000_000n), // tx_cap_lamports
    vec([concat(PK(13), u64le(400_000_000n))]), // token_caps
    ...Array.from({ length: 4 }, () => u64le(0n)), // strategy_debt
    ...Array.from({ length: 4 }, () => u64le(0n)), // pending_total
    ...Array.from({ length: 24 }, () => u64le(0n)), // spent_sol_hourly
    vec([]), // spent_token_hourly (fixture need not use real size)
    vec([]), // spent_swap_hourly
    u64le(0n), // window_start_hour
    Uint8Array.of(0), // no pending config
    Uint8Array.of(0), // no proposed admin
  )

describe('parseStrategyState', () => {
  describe('expected behavior', () => {
    it('should decode all fields the keeper needs', () => {
      // ARRANGE
      expect.assertions(9)
      const data = stateBytes()

      // ACT
      const state = parseStrategyState(data)

      // ASSERT
      expect(state.delegate).toBe(encodeBase58(PK(2)))
      expect(state.treasury).toBe(encodeBase58(PK(4)))
      expect(state.paused).toBe(false)
      expect(state.memberWhitelist).toEqual([encodeBase58(PK(30)), encodeBase58(PK(31))])
      expect(state.strategies[0]).toMatchObject({
        collateralMint: encodeBase58(PK(12)),
        kaminoMarket: '11111111111111111111111111111111',
        kaminoProgram: '11111111111111111111111111111111',
        kaminoReserve: '11111111111111111111111111111111',
        positionId: 124,
        shareMint: encodeBase58(PK(15)),
        vaultId: 52n,
      })
      expect(state.mintPairs[0]?.maxDeviationBps).toBe(50)
      expect(state.mintPairs[0]?.dailyCap).toBe(7_500_000n)
      expect(state.tokenCaps[0]?.mint).toBe(encodeBase58(PK(13)))
      expect(state.tokenCaps[0]?.dailyCap).toBe(400_000_000n)
    })
  })
})

describe('parseMemberDeposit', () => {
  describe('expected behavior', () => {
    it('should decode member, strategy index and pending amount', () => {
      // ARRANGE
      expect.assertions(3)
      const data = concat(
        DISC,
        PK(42),
        Uint8Array.of(1),
        u64le(123_456_789n),
        PK(12), // collateral mint
        PK(15), // share mint
        u64le(77n), // issued
        Uint8Array.of(255),
      )

      // ACT
      const dep = parseMemberDeposit(data)

      // ASSERT
      expect(dep.member).toBe(encodeBase58(PK(42)))
      expect(dep.strategyIndex).toBe(1)
      expect(dep.pending).toBe(123_456_789n)
    })
  })
})

describe('issueSharesIx', () => {
  describe('expected behavior', () => {
    it('should encode the anchor discriminator, amount and account order', async () => {
      // ARRANGE
      expect.assertions(5)
      const member = encodeBase58(PK(42)) as never
      const deposit = {
        collateralMint: encodeBase58(PK(12)),
        issued: 0n,
        member,
        pending: 200_000_000n,
        shareMint: encodeBase58(PK(15)),
        strategyIndex: 0,
      } as never
      const depositPda = encodeBase58(PK(77)) as never
      const strategy = { collateralMint: encodeBase58(PK(12)), shareMint: encodeBase58(PK(15)) } as never

      // ACT
      const ix = await issueSharesIx(
        encodeBase58(PK(2)) as never,
        deposit,
        depositPda,
        strategy,
        200_000_000n,
        'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as never,
      )

      // ASSERT — caller, state, vault, memberDeposit, source, destination, token
      expect(ix.accounts?.length).toBe(9)
      expect(ix.accounts?.[0]?.role).toBe(3) // WRITABLE_SIGNER
      expect(ix.accounts?.[3]?.address).toBe(depositPda)
      expect(ix.data?.length).toBe(16) // disc(8) + u64
      expect(Array.from(ix.data?.slice(8) ?? [])).toEqual(Array.from(u64le(200_000_000n)))
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject a malformed member address', async () => {
      // ARRANGE
      expect.assertions(1)
      const deposit = { member: '!!!not-base58!!!', pending: 1n, strategyIndex: 0 }

      // ACT & ASSERT
      await expect(
        issueSharesIx(
          encodeBase58(PK(2)) as never,
          deposit as never,
          'x' as never,
          { shareMint: 'y' } as never,
          1n,
          'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as never,
        ),
      ).rejects.toThrow()
    })
  })
})

describe('vaultAta', () => {
  describe('expected behavior', () => {
    it('should derive a deterministic ATA for the vault PDA', async () => {
      // ARRANGE
      expect.assertions(2)
      const mint = encodeBase58(PK(15)) as never

      // ACT
      const a = await vaultAta(mint, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as never)
      const b = await vaultAta(mint, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as never)

      // ASSERT
      expect(a).toBe(b)
      expect(a).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
    })
  })
})

describe('readStrategyState', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should return null when the state account does not exist (program not initialized)', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ jsonrpc: '2.0', result: { context: { slot: 1 }, value: null } }), {
          status: 200,
        }),
      )

      // ACT
      const result = await readStrategyState()

      // ASSERT
      expect(result).toBeNull()
    })

    it('should parse the state when the account exists', async () => {
      // ARRANGE
      expect.assertions(2)
      const dataB64 = Buffer.from(stateBytes()).toString('base64')
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            result: { context: { slot: 1 }, value: { data: [dataB64, 'base64'], lamports: 1, owner: 'x' } },
          }),
          { status: 200 },
        ),
      )

      // ACT
      const result = await readStrategyState()

      // ASSERT
      expect(result).not.toBeNull()
      expect(result?.delegate).toBe(encodeBase58(PK(2)))
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should throw when the RPC call fails', async () => {
      // ARRANGE
      expect.assertions(1)
      vi.mocked(fetch).mockRejectedValueOnce(new Error('network down'))

      // ACT & ASSERT
      await expect(readStrategyState()).rejects.toThrow()
    })
  })
})

const i128le = (value: bigint) => {
  const out = new Uint8Array(16)
  const unsigned = BigInt.asUintN(128, value)
  for (let i = 0; i < 16; i++) out[i] = Number((unsigned >> BigInt(i * 8)) & 0xffn)
  return out
}
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64')
const rawIx = (programId: string, data: Uint8Array) => ({
  accounts: [],
  data: b64(data),
  programId,
})

describe('sanitizeProviderPreInstructions', () => {
  describe('expected behavior', () => {
    it('should keep a bounded compute limit, drop priority fees, and rewrite ATA rent payment to the delegate', async () => {
      // ARRANGE
      expect.assertions(5)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const mint = encodeBase58(PK(7))
      const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
      const ata = await vaultAta(mint as never, tokenProgram as never)
      const limit = rawIx('ComputeBudget111111111111111111111111111111', Uint8Array.of(2, 192, 92, 21, 0))
      const priority = rawIx(
        'ComputeBudget111111111111111111111111111111',
        Uint8Array.of(3, 255, 255, 255, 255, 255, 255, 255, 255),
      )
      const createAta = {
        accounts: [
          { isSigner: true, isWritable: true, pubkey: vault },
          { isSigner: false, isWritable: true, pubkey: ata },
          { isSigner: false, isWritable: false, pubkey: vault },
          { isSigner: false, isWritable: false, pubkey: mint },
          { isSigner: false, isWritable: false, pubkey: '11111111111111111111111111111111' },
          { isSigner: false, isWritable: false, pubkey: tokenProgram },
        ],
        data: b64(Uint8Array.of(1)),
        programId: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      }

      // ACT
      const result = await sanitizeProviderPreInstructions(
        [limit, priority, createAta],
        vault as never,
        delegate as never,
        'test provider',
      )

      // ASSERT
      expect(result).toHaveLength(2)
      expect(result[0]?.programId).toBe('ComputeBudget111111111111111111111111111111')
      expect(result[1]?.accounts[0]?.pubkey).toBe(delegate)
      expect(result[1]?.accounts[0]?.isSigner).toBe(true)
      expect(result[1]?.accounts.some((account) => account.pubkey === vault && account.isSigner)).toBe(false)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject unsupported programs and vault-signed protocol setup instructions', async () => {
      // ARRANGE
      expect.assertions(3)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const unknown = rawIx(encodeBase58(PK(99)), Uint8Array.of(1))
      const lookupTable = rawIx('AddressLookupTab1e1111111111111111111111111', Uint8Array.of(0))
      const vaultSignedKlend = {
        accounts: [{ isSigner: true, isWritable: false, pubkey: vault }],
        data: b64(Uint8Array.of(2, 218, 138, 235, 79, 201, 25, 102)),
        programId: encodeBase58(PK(16)),
      }

      // ACT & ASSERT
      await expect(
        sanitizeProviderPreInstructions([unknown], vault as never, delegate as never, 'test provider'),
      ).rejects.toThrow('unsupported pre-instruction')
      await expect(
        sanitizeProviderPreInstructions(
          [vaultSignedKlend],
          vault as never,
          delegate as never,
          'test provider',
          encodeBase58(PK(16)) as never,
        ),
      ).rejects.toThrow('outside the program wrapper')
      await expect(
        sanitizeProviderPreInstructions([lookupTable], vault as never, delegate as never, 'test provider'),
      ).rejects.toThrow('lookup-table setup requires the vault signature')
    })
  })
})

describe('validateOperateProviderInstruction', () => {
  describe('expected behavior', () => {
    it('should accept the configured program, operate discriminator and exact deltas', () => {
      // ARRANGE
      expect.assertions(1)
      const data = concat(
        Uint8Array.of(217, 106, 208, 99, 116, 151, 42, 135),
        i128le(1_000n),
        i128le(-500n),
        Uint8Array.of(0),
        u32le(0),
      )

      // ACT & ASSERT
      expect(() =>
        validateOperateProviderInstruction(
          rawIx(encodeBase58(PK(10)), data),
          encodeBase58(PK(10)) as never,
          1_000n,
          -500n,
        ),
      ).not.toThrow()
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject wrong programs, discriminators and mismatched deltas', () => {
      // ARRANGE
      expect.assertions(3)
      const data = concat(
        Uint8Array.of(217, 106, 208, 99, 116, 151, 42, 135),
        i128le(1_000n),
        i128le(-500n),
        Uint8Array.of(0),
        u32le(0),
      )

      // ACT & ASSERT
      expect(() =>
        validateOperateProviderInstruction(
          rawIx(encodeBase58(PK(99)), data),
          encodeBase58(PK(10)) as never,
          1_000n,
          -500n,
        ),
      ).toThrow('vaults program')
      expect(() =>
        validateOperateProviderInstruction(
          rawIx(encodeBase58(PK(10)), Uint8Array.of(1, 2, 3)),
          encodeBase58(PK(10)) as never,
          1n,
          1n,
        ),
      ).toThrow('discriminator')
      expect(() =>
        validateOperateProviderInstruction(
          rawIx(encodeBase58(PK(10)), data),
          encodeBase58(PK(10)) as never,
          999n,
          -500n,
        ),
      ).toThrow('deltas')
    })
  })
})

describe('validateKaminoProviderInstruction', () => {
  describe('expected behavior', () => {
    it('should accept a klend deposit flow discriminator on the configured program', () => {
      // ARRANGE
      expect.assertions(1)
      const data = concat(Uint8Array.of(216, 224, 191, 27, 204, 151, 102, 175), u64le(10n))

      // ACT & ASSERT
      expect(() =>
        validateKaminoProviderInstruction(rawIx(encodeBase58(PK(16)), data), encodeBase58(PK(16)) as never),
      ).not.toThrow()
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject a wrong klend program or an init discriminator in a flow wrapper', () => {
      // ARRANGE
      expect.assertions(2)
      const initData = Uint8Array.of(117, 169, 176, 69, 197, 23, 15, 162)

      // ACT & ASSERT
      expect(() =>
        validateKaminoProviderInstruction(rawIx(encodeBase58(PK(99)), initData), encodeBase58(PK(16)) as never, true),
      ).toThrow('klend program')
      expect(() =>
        validateKaminoProviderInstruction(rawIx(encodeBase58(PK(16)), initData), encodeBase58(PK(16)) as never),
      ).toThrow('discriminator')
    })
  })
})

const hexBytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'))
const OPERATE_DISC_BYTES = Uint8Array.of(217, 106, 208, 99, 116, 151, 42, 135)
const KLEND_DEPOSIT_DISC_BYTES = Uint8Array.of(216, 224, 191, 27, 204, 151, 102, 175)
const VAULTS_PROGRAM = encodeBase58(PK(10))
const KLEND_PROGRAM = encodeBase58(PK(16))
const LOOKUP_TABLE_PROGRAM_ID = 'AddressLookupTab1e1111111111111111111111111'

const operateData = (col: bigint, debt: bigint) =>
  concat(OPERATE_DISC_BYTES, i128le(col), i128le(debt), Uint8Array.of(0), u32le(0))

const operateStrategy = () => ({ positionId: 124, vaultId: 52n, vaultsProgram: VAULTS_PROGRAM }) as never

const kaminoStrategy = () =>
  ({
    kaminoMarket: encodeBase58(PK(17)),
    kaminoProgram: KLEND_PROGRAM,
    kaminoReserve: encodeBase58(PK(18)),
  }) as never

const mockProviderResponse = (ixs: unknown[]) => {
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify(ixs), { status: 200 }))
}

describe('kaminoDepositInstruction', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should drop lookup-table instructions silently and zero the init_user_metadata lookup-table arg', async () => {
      // ARRANGE
      expect.assertions(5)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const lutIx = rawIx(LOOKUP_TABLE_PROGRAM_ID, Uint8Array.of(0, 1, 2, 3))
      const initMetadata = rawIx(KLEND_PROGRAM, concat(hexBytes('75a9b045c5170fa2'), PK(9)))
      const deposit = rawIx(KLEND_PROGRAM, concat(KLEND_DEPOSIT_DISC_BYTES, u64le(1_000_000n)))
      mockProviderResponse([lutIx, initMetadata, deposit])

      // ACT
      const result = await kaminoDepositInstruction(kaminoStrategy(), vault as never, delegate as never, 1_000_000n, 6)

      // ASSERT
      expect(result.preInstructions).toHaveLength(0)
      expect(result.initInstructions).toHaveLength(1)
      const rewritten = Uint8Array.from(Buffer.from(result.initInstructions[0]?.data ?? '', 'base64'))
      expect(rewritten).toHaveLength(40)
      expect(Array.from(rewritten.slice(0, 8))).toEqual(Array.from(hexBytes('75a9b045c5170fa2')))
      expect(rewritten.slice(8, 40).every((byte) => byte === 0)).toBe(true)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should throw when the init_user_metadata data length is not exactly 40', async () => {
      // ARRANGE
      expect.assertions(1)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const initMetadata = rawIx(KLEND_PROGRAM, concat(hexBytes('75a9b045c5170fa2'), Uint8Array.of(1, 2, 3, 4)))
      const deposit = rawIx(KLEND_PROGRAM, concat(KLEND_DEPOSIT_DISC_BYTES, u64le(1_000_000n)))
      mockProviderResponse([initMetadata, deposit])

      // ACT & ASSERT
      await expect(
        kaminoDepositInstruction(kaminoStrategy(), vault as never, delegate as never, 1_000_000n, 6),
      ).rejects.toThrow('expected exactly 40')
    })
  })
})

describe('jupiterOperateInstruction', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should rewrite tick-setup payers to the delegate and keep provider order ahead of the operate', async () => {
      // ARRANGE
      expect.assertions(9)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const payerMeta = { isSigner: true, isWritable: true, pubkey: vault }
      const tickSetup = {
        accounts: [payerMeta, { isSigner: false, isWritable: true, pubkey: encodeBase58(PK(30)) }],
        data: b64(hexBytes('160d3e8d4959b21d')),
        programId: VAULTS_PROGRAM,
      }
      const computeLimit = rawIx('ComputeBudget111111111111111111111111111111', Uint8Array.of(2, 192, 92, 21, 0))
      const branchSetup = {
        accounts: [payerMeta, { isSigner: false, isWritable: true, pubkey: encodeBase58(PK(31)) }],
        data: b64(hexBytes('a25b3917e45d6f15')),
        programId: VAULTS_PROGRAM,
      }
      const operate = rawIx(VAULTS_PROGRAM, operateData(1_000n, 500n))
      mockProviderResponse([tickSetup, computeLimit, branchSetup, operate])

      // ACT
      const result = await jupiterOperateInstruction(operateStrategy(), vault as never, delegate as never, 1_000n, 500n)

      // ASSERT — setup instructions keep the provider order and land in the
      // pre-instructions (always sent before the wrapped operate)
      expect(result.preInstructions).toHaveLength(3)
      expect(result.preInstructions[0]?.programId).toBe(VAULTS_PROGRAM)
      expect(result.preInstructions[0]?.accounts[0]?.pubkey).toBe(delegate)
      expect(result.preInstructions[0]?.accounts[0]?.isSigner).toBe(true)
      expect(result.preInstructions[0]?.accounts[0]?.isWritable).toBe(true)
      expect(result.preInstructions[1]?.programId).toBe('ComputeBudget111111111111111111111111111111')
      expect(result.preInstructions[2]?.programId).toBe(VAULTS_PROGRAM)
      expect(result.preInstructions[2]?.accounts[0]?.pubkey).toBe(delegate)
      expect(result.operate.data).toBe(operate.data)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject init_position pointing at the DEPLOY.md bootstrap procedure', async () => {
      // ARRANGE
      expect.assertions(1)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const initPosition = {
        accounts: [{ isSigner: true, isWritable: true, pubkey: vault }],
        data: b64(hexBytes('c5140a0161a0b15b')),
        programId: VAULTS_PROGRAM,
      }
      const operate = rawIx(VAULTS_PROGRAM, operateData(1_000n, 500n))
      mockProviderResponse([initPosition, operate])

      // ACT & ASSERT
      await expect(
        jupiterOperateInstruction(operateStrategy(), vault as never, delegate as never, 1_000n, 500n),
      ).rejects.toThrow('solana-programs/DEPLOY.md')
    })

    it('should reject a second vaults-program instruction that is not a setup discriminator', async () => {
      // ARRANGE
      expect.assertions(1)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const mystery = {
        accounts: [{ isSigner: true, isWritable: true, pubkey: vault }],
        data: b64(hexBytes('deadbeefdeadbeef')),
        programId: VAULTS_PROGRAM,
      }
      const operate = rawIx(VAULTS_PROGRAM, operateData(1_000n, 500n))
      mockProviderResponse([mystery, operate])

      // ACT & ASSERT
      await expect(
        jupiterOperateInstruction(operateStrategy(), vault as never, delegate as never, 1_000n, 500n),
      ).rejects.toThrow('unsupported vaults-program instruction')
    })

    it('should still reject a lookup-table instruction in the operate path', async () => {
      // ARRANGE
      expect.assertions(1)
      const vault = encodeBase58(PK(5))
      const delegate = encodeBase58(PK(6))
      const lutIx = rawIx(LOOKUP_TABLE_PROGRAM_ID, Uint8Array.of(0, 1, 2, 3))
      const operate = rawIx(VAULTS_PROGRAM, operateData(1_000n, 500n))
      mockProviderResponse([lutIx, operate])

      // ACT & ASSERT
      await expect(
        jupiterOperateInstruction(operateStrategy(), vault as never, delegate as never, 1_000n, 500n),
      ).rejects.toThrow('lookup-table setup')
    })
  })
})
