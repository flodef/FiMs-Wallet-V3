// Leveraged redeem settlement — the custodial transaction that pays a claim
// out. One transaction: burn the net-of-carve product units, route the carve
// to the tontine wallet in product units, deliver the collateral 1:1 on the
// burned units. Every debit of a custody account is declared to the
// simulation guard — the burn included.
//
// The carve stays in product units inside the system (tontine-owned claims):
// it never leaves the backing, so the supply/collateral invariant is exact
// before, during and after settlement.
import { type Address, address, createSolanaRpc, type Instruction, type Signature } from '@solana/kit'
import {
  getBurnInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from '@solana-program/token-2022'
import { custodialAta, custodialSigner, mintProgram, sendCustodialTransaction } from '../custodial.js'
import { FIMS_TONTINE_ADDRESS } from '../fims-constants.js'
import { rpcUrl, tokenBalance } from '../solana-util.js'
import { LEVERAGED_PRODUCTS, type LeveragedProduct } from './config.js'
import type { RedeemSplit } from './redeem-core.js'

export interface SettleLeveragedRedeemInput {
  // Member receiving the collateral.
  owner: Address
  product: LeveragedProduct
  split: RedeemSplit
}

export async function settleLeveragedRedeem({ owner, product, split }: SettleLeveragedRedeemInput): Promise<Signature> {
  const config = LEVERAGED_PRODUCTS[product]
  if (split.burnRaw <= 0n && split.carveRaw <= 0n) throw new Error('nothing to settle')
  const signer = await custodialSigner()
  const mint = address(config.mint)
  const collateral = address(config.collateralMint)
  const mintProg = await mintProgram(mint)
  const collateralProg = await mintProgram(collateral)
  const custodyMintAta = await custodialAta(mint, signer.address, mintProg)
  const custodyCollateralAta = await custodialAta(collateral, signer.address, collateralProg)
  const memberCollateralAta = await custodialAta(collateral, owner, collateralProg)

  const instructions: Instruction[] = [
    // Collateral delivery — created idempotently so a first-time holder's
    // redeem cannot fail on a missing ATA.
    getCreateAssociatedTokenIdempotentInstruction({
      ata: memberCollateralAta,
      mint: collateral,
      owner,
      payer: signer,
      tokenProgram: collateralProg,
    }),
    getTransferCheckedInstruction(
      {
        amount: split.collateralRaw,
        authority: signer,
        decimals: config.collateralDecimals,
        destination: memberCollateralAta,
        mint: collateral,
        source: custodyCollateralAta,
      },
      { programAddress: collateralProg },
    ),
  ]
  const debits = new Map<Address, bigint>([[custodyCollateralAta, split.collateralRaw]])

  if (split.burnRaw > 0n) {
    instructions.push(
      getBurnInstruction(
        { account: custodyMintAta, amount: split.burnRaw, authority: signer, mint },
        { programAddress: mintProg },
      ),
    )
    debits.set(custodyMintAta, (debits.get(custodyMintAta) ?? 0n) + split.burnRaw + split.carveRaw)
  }

  if (split.carveRaw > 0n) {
    const tontine = address(FIMS_TONTINE_ADDRESS)
    const tontineAta = await custodialAta(mint, tontine, mintProg)
    instructions.push(
      getCreateAssociatedTokenIdempotentInstruction({
        ata: tontineAta,
        mint,
        owner: tontine,
        payer: signer,
        tokenProgram: mintProg,
      }),
      getTransferCheckedInstruction(
        {
          amount: split.carveRaw,
          authority: signer,
          decimals: config.wrappedDecimals,
          destination: tontineAta,
          mint,
          source: custodyMintAta,
        },
        { programAddress: mintProg },
      ),
    )
  }

  return sendCustodialTransaction(instructions, { maxDebits: debits })
}

// Collateral float available for instant settlement — the custody ATA balance
// of the product's collateral mint. The keeper tops this up by unwinding
// positions when redeems queue.
export async function leveragedCollateralFloat(product: LeveragedProduct): Promise<bigint> {
  const config = LEVERAGED_PRODUCTS[product]
  const signer = await custodialSigner()
  const collateral = address(config.collateralMint)
  const collateralProg = await mintProgram(collateral)
  const ataAddress = await custodialAta(collateral, signer.address, collateralProg)
  return tokenBalance(createSolanaRpc(rpcUrl()), ataAddress)
}
