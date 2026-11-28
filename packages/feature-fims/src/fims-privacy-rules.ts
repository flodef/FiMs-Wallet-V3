import { FIMS_TONTINE_ADDRESS, FIMS_TREASURY_ADDRESS } from './fims-constants.ts'
import { computeFimsSendSplit } from './fims-realized.ts'

export const FIMS_STRATEGY_PROGRAM_ADDRESS = 'AtmC4gPAEZ1r4fD698mDaCpGEC5WZN5f4z55zscsdVmS'
export const FIMS_STRATEGY_STATE_ADDRESS = '2uvpWqWtMtj9ccRLv7TdheLA9eT3xfWvG6PnZEyEjz6X'
export const FIMS_STRATEGY_VAULT_ADDRESS = 'DT6NnBHD9GRWKjas9iVp9gjr38UhCod9Ze4GgMn7v3dR'

export const PRIVACY_BLOCKED_RECIPIENTS: ReadonlySet<string> = new Set([
  FIMS_TONTINE_ADDRESS,
  FIMS_TREASURY_ADDRESS,
  FIMS_STRATEGY_PROGRAM_ADDRESS,
  FIMS_STRATEGY_STATE_ADDRESS,
  FIMS_STRATEGY_VAULT_ADDRESS,
])

export type PrivacyRecipientStatus = 'blocked' | 'ok'

export function privacyRecipientStatus(
  recipient: string,
  blocked: ReadonlySet<string> = PRIVACY_BLOCKED_RECIPIENTS,
): PrivacyRecipientStatus {
  return blocked.has(recipient) ? 'blocked' : 'ok'
}

export interface PrivacySplitInput {
  amount: bigint
  avgBuyEur: null | number
  feeRate: number
  networkType: string
  priceEur: null | number
  tontineRate: number
}

// Public sends apply the split only on mainnet (see getSendExtraRecipients).
// This feature is devnet-only today, so the returned split is normally zero;
// keeping the same network rule is deliberate and prevents a devnet-only fee.
export function computePrivacySendSplit(input: PrivacySplitInput): {
  destination: bigint
  fee: bigint
  tontine: bigint
} {
  if (input.networkType !== 'solana:mainnet') {
    return { destination: input.amount, fee: 0n, tontine: 0n }
  }
  return computeFimsSendSplit({
    amount: input.amount,
    avgBuyEur: input.avgBuyEur,
    feeRate: input.feeRate,
    priceEur: input.priceEur,
    tontineRate: input.tontineRate,
  })
}

export type PrivacyRegistrationDecision = 'private-transfer' | 'public-withdrawal'

export function privacyTransferDecision(registered: boolean): PrivacyRegistrationDecision {
  return registered ? 'private-transfer' : 'public-withdrawal'
}
