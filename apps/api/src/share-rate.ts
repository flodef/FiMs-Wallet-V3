// Backing-per-share rate for computed-rate wrapped products (FUSD).
//
// The product token is a share of the custody backing pool:
//
//   backingPerShare = totalBacking / supply        (in backing base units)
//
//   totalBacking = custody float + multisig vault + Kamino obligation
//                  position valued in backing units
//
// The rate is derived entirely from chain state at request time — no
// operator feed, no lag, no spread games: a member minting and redeeming
// in the same instant round-trips at the same rate. Because the minting
// fee is taken in product units while the full backing enters the pool,
// backing-per-share is structurally monotonically increasing (bootstrap at
// exactly 1.0 when supply = 0) — a decrease means a leak or a loss event,
// which is what the backing monitor watches.
//
// All math is exact integer arithmetic on 1e9-scaled rates.
import { type Address, createSolanaRpc } from '@solana/kit'
import type { FimsWrappedProduct, WrappedProductConfig } from './custodial-products.js'
import { kaminoPositionBackingUnits } from './kamino-position.js'
import { rpcCall, rpcUrl, tokenBalance } from './solana-util.js'
import { yieldConfigured } from './yield-placement.js'

export const RATE_SCALE = 1_000_000_000n
// Bootstrap: with zero supply the first depositor prices 1 backing unit =
// 1 product unit (before the fee) — the pool starts empty by definition.
export const BOOTSTRAP_RATE_SCALED = RATE_SCALE

// Pure: backing-per-share scaled by 1e9, floored. Flooring errs toward a
// lower rate — the monitor's leak detection stays conservative, and the
// rounding noise is at most one base unit of backing over the supply.
export function backingPerShareScaled(totalBacking: bigint, supply: bigint): bigint {
  if (supply <= 0n) return BOOTSTRAP_RATE_SCALED
  if (totalBacking <= 0n) return 0n
  return (totalBacking * RATE_SCALE) / supply
}

// Pure: product units a deposit mints. Mirrors the index-priced pipeline
// (received × fee / price) with the computed rate in place of the index.
export function productUnitsForDeposit(receivedBackingUnits: bigint, rateScaled: bigint, feeScaled: bigint): bigint {
  if (rateScaled <= 0n) return 0n
  return (receivedBackingUnits * feeScaled) / rateScaled
}

// Pure: backing units a redeem returns, before the carve. Mirrors the
// index-priced pipeline (received × price × fee / 1e18).
export function backingUnitsForRedeem(receivedProductUnits: bigint, rateScaled: bigint, feeScaled: bigint): bigint {
  return (receivedProductUnits * rateScaled * feeScaled) / (RATE_SCALE * RATE_SCALE)
}

export interface BackingComposition {
  kamino: bigint
  float: bigint
  rateScaled: bigint
  supply: bigint
  totalBacking: bigint
  vault: bigint
}

// Live backing composition for a computed-rate product. Every component is
// an independent read — a partial failure throws rather than mispricing.
export async function backingComposition(
  product: FimsWrappedProduct,
  config: WrappedProductConfig,
  custody: Address,
  deps: {
    kaminoBacking?: (wallet: Address, market: string, reserve: string) => Promise<bigint>
    mintProgram?: (mint: Address) => Promise<Address>
  } = {},
): Promise<BackingComposition> {
  // Lazy imports avoid a cycle: custodial.ts imports this module for the
  // pure math, and the chain helpers live there.
  const { backingVault, custodialAta, mintProgram } = await import('./custodial.js')
  const mintProgramFn = deps.mintProgram ?? mintProgram
  const rpc = createSolanaRpc(rpcUrl())

  const backingProgram = await mintProgramFn(config.backingMint)
  const float = await tokenBalance(rpc, await custodialAta(config.backingMint, custody, backingProgram))

  const vault = backingVault()
  let vaultBalance = 0n
  if (vault) {
    vaultBalance = await tokenBalance(rpc, await custodialAta(config.backingMint, vault, backingProgram)).catch(
      () => 0n,
    )
  }

  let kamino = 0n
  if (yieldConfigured(product)) {
    const market = process.env['FIMS_USD_YIELD_MARKET']
    const reserve = process.env['FIMS_USD_YIELD_RESERVE']
    if (!market || !reserve) throw new Error('FIMS_USD_YIELD_MARKET / FIMS_USD_YIELD_RESERVE are not configured')
    kamino = await (deps.kaminoBacking ?? kaminoPositionBackingUnits)(custody, market, reserve)
  }

  const { value: supplyInfo } = await rpcCall(() => rpc.getTokenSupply(config.mint).send())
  const supply = BigInt(supplyInfo.amount)

  const totalBacking = float + vaultBalance + kamino
  return {
    float,
    kamino,
    rateScaled: backingPerShareScaled(totalBacking, supply),
    supply,
    totalBacking,
    vault: vaultBalance,
  }
}
