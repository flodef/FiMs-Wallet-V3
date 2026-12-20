// Leveraged-loop product registry — FSOL (collateral JupSOL) and FLiP
// (collateral JLP). See docs/leveraged-loop-design.md for the full design:
// positions are owned by the custodial key, members hold the wrapped token
// 1:1 in underlying units, the spread between borrow cost and lend yield is
// the protocol revenue.
import { envFloat } from '../env.js'

export type LeveragedProduct = 'fsol' | 'flip'

export interface LeveragedProductConfig {
  // Wrapped token mint (what members hold) — existing mainnet mints.
  mint: string
  // Ledger/price symbol of the wrapped token.
  symbol: 'FSOL' | 'FLiP'
  // Collateral token the loop leverages.
  collateralMint: string
  collateralSymbol: 'JupSOL' | 'JLP'
  collateralDecimals: number
  // Jupiter Lend supply symbol used to match positions of this product.
  lendSupplySymbol: 'JLP' | 'JupSOL'
  // Debt side of the loop — pinned to USDC (user decision: deeper borrow
  // liquidity than USDG vaults, no USDT exposure). The vault ids are the
  // canonical (collateral, USDC) Jupiter Lend vaults; positions in any other
  // debt token are NOT loop positions and must never be touched.
  debtMint: string
  lendVaultId: number
  // Wrapped token decimals (both legacy mints use 9).
  wrappedDecimals: number
}

export const FSOL_MINT = '6hoGUYo5VengrsRtyyvs2y7KPf4mwWdv7V8C7GJg6Uy'
export const FLIP_MINT = 'FLiPpMfKenthVe7XHAE41msm5t63R5EwpUi5Swo5qjpN'
export const JUPSOL_MINT = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v'
export const JLP_MINT = '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4'
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const USDG_MINT = '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH'

export const LEVERAGED_PRODUCTS: Record<LeveragedProduct, LeveragedProductConfig> = {
  flip: {
    collateralDecimals: 6,
    collateralMint: JLP_MINT,
    collateralSymbol: 'JLP',
    debtMint: USDC_MINT,
    lendSupplySymbol: 'JLP',
    lendVaultId: 8,
    mint: FLIP_MINT,
    symbol: 'FLiP',
    wrappedDecimals: 9,
  },
  fsol: {
    collateralDecimals: 9,
    collateralMint: JUPSOL_MINT,
    collateralSymbol: 'JupSOL',
    debtMint: USDC_MINT,
    lendSupplySymbol: 'JupSOL',
    lendVaultId: 13,
    mint: FSOL_MINT,
    symbol: 'FSOL',
    wrappedDecimals: 9,
  },
}

// LTV calibration — validated against the worst historical drawdowns since
// JLP inception (docs/leveraged-loop-design.md): at target 0.50, liquidation
// requires a -33% collateral move with zero intervention, beyond the worst
// 24h ever observed on both assets (JLP -11.6%, SOL -23.2%). Overridable via
// env, fail-closed on malformed values like every security knob.
export function ltvTarget(): number {
  return envFloat('FIMS_LEVERAGE_LTV_TARGET', 0.5)
}

// Hard trigger: at or above this LTV the keeper deleverages back to target
// regardless of the drift band.
export function ltvAction(): number {
  return envFloat('FIMS_LEVERAGE_LTV_ACTION', 0.6)
}

// Drift hysteresis: below action, the keeper only corrects when the LTV has
// drifted more than this band from target — avoids churning borrow/repay on
// noise. The gap between target+band and action is intentional: drift into
// that zone is tolerated, a fast spike to action is not.
export function ltvBand(): number {
  return envFloat('FIMS_LEVERAGE_LTV_BAND', 0.05)
}

// Harvest safety margin: stable deposits must stay above debt × (1+margin)
// so redemptions can always repay the borrow that frees collateral. Only the
// excess above that floor is harvestable protocol revenue.
export function harvestMargin(): number {
  return envFloat('FIMS_LEVERAGE_HARVEST_MARGIN', 0.15)
}

// Minimum USD size of any keeper action — below this the drift is dust and
// the transaction costs more than it fixes.
export function minActionUsd(): number {
  return envFloat('FIMS_LEVERAGE_MIN_ACTION_USD', 25)
}
