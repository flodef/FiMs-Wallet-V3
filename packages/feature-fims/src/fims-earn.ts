import { MINT_EURC } from '@workspace/solana-client/constants'

// ─── Épargne (yield savings) ────────────────────────────────────────────────
// Members hold the yield-bearing tokens DIRECTLY in their wallet — no FiMs
// custody, no wrapped product. Entry/exit are protocol instructions signed by
// the member, composed client-side with the operating fee and the tontine
// carve riding along in the same transaction:
//
//   deposit:  X asset in → fee (asset, treasury) + deposit (X − fee)
//             carve is always zero — the input asset is a par stable.
//   withdraw: Y shares in → carve (shares, tontine) + fee (shares, treasury)
//             + redeem (Y − carve − fee). The carve hits the realized gain:
//             yield tokens appreciate against their asset, so the member's
//             cost basis comes from the chain-priced deposit legs.
//
// Jupiter Lend Earn tokens are liquid (the member truly holds jlEURC), so
// the standard chain cost-basis reconstruction works unchanged.

export interface FimsEarnProduct {
  // Underlying asset the member deposits/receives (EURC).
  assetMint: string
  assetSymbol: string
  decimals: number
  // Yield token the member holds (jlEURC).
  mint: string
  symbol: string
  venue: 'jupiter-earn'
}

export const FIMS_EARN_PRODUCTS: readonly FimsEarnProduct[] = [
  {
    assetMint: MINT_EURC,
    assetSymbol: 'EURC',
    decimals: 6,
    mint: 'GcV9tEj62VncGithz4o4N9x6HWXARxuRgEAYk9zahNA8',
    symbol: 'jlEURC',
    venue: 'jupiter-earn',
  },
]

// Jupiter Lend Earn pool state relevant to quoting, from
// GET api.jup.ag/lend/v1/earn/tokens. The convert rates are scaled per whole
// token unit: depositing 1 asset unit (10^decimals raw) mints `convertToShares`
// raw shares, and 1 share unit redeems `convertToAssets` raw assets.
export interface FimsEarnPool {
  convertToAssets: bigint
  convertToShares: bigint
  // Supply APY in basis points (322 = 3.22%).
  rateBps: number
}

const WHOLE = 1_000_000n // both épargne tokens are 6-decimal

// Raw shares minted for `assets` raw asset units at the pool rate — the
// pool floors, and the rate only drifts upward with yield.
export function earnDepositShares(pool: FimsEarnPool, assets: bigint): bigint {
  return (assets * pool.convertToShares) / WHOLE
}

// Raw asset units redeemed for `shares` raw share units at the pool rate.
export function earnWithdrawAssets(pool: FimsEarnPool, shares: bigint): bigint {
  return (shares * pool.convertToAssets) / WHOLE
}

// Floor applied to the simulated inflow check: the pool rate drifts only
// upward with yield (fewer shares per asset over time, more assets per
// share), and integer rounding costs a raw unit or two — a 1% tolerance is
// far above drift, far below anything worth stealing.
export function earnReceiveFloor(estimate: bigint): bigint {
  return (estimate * 99n) / 100n
}
