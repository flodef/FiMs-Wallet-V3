// Harvest sweep — the stable leg of the leveraged loop is unencumbered (it
// collateralizes nothing), so everything above the safety floor
// debt × (1 + margin) is protocol revenue and swept to the operator address.
// The floor guarantees redemptions can always repay the borrow that frees
// collateral; the margin is the hysteresis that makes the sweep
// self-throttling (right after a sweep the excess is exactly zero).
//
// Two independent transactions, per the executor's failure-isolation rule:
//   1. kamino-withdraw of the sweep amount — custody stables increase
//   2. SPL transfer custody → harvest address — declared debit through the
//      custody simulation guard like every custodial outflow
// A crash between them leaves the excess in custody; the next pass simply
// sweeps it then. Nothing can end up backing-less: the floor is computed
// from the same reads the keeper uses for its decisions.
import { address, type Signature } from '@solana/kit'
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from '@solana-program/token-2022'
import { custodialAta, custodialSigner, mintProgram, sendCustodialTransaction } from '../custodial.js'
import { asInstructionList, assertSafeYieldInstructions, toInstruction } from '../yield-placement.js'
import { harvestAddress, USDG_MINT } from './config.js'
import { buildKaminoInstructionsPayload } from './execute.js'
import { harvestableUsd } from './health.js'

// Pure decision — USDG units to sweep this pass, 0 for none. The dust filter
// is the same minimum action size as the LTV machinery: below it the sweep
// costs more than it moves. USDG is a par stable, so USD sizing IS unit
// sizing (6 decimals at conversion time).
export function planHarvestSweep({
  margin,
  minActionUsd,
  stableDepositsUsd,
  totalDebtUsd,
}: {
  margin: number
  minActionUsd: number
  stableDepositsUsd: number
  totalDebtUsd: number
}): number {
  const sweep = harvestableUsd(stableDepositsUsd, totalDebtUsd, margin)
  return sweep >= minActionUsd ? sweep : 0
}

// Withdraw `usdgUnits` from the leveraged Kamino venue into custody, then
// transfer them to the configured harvest address. Throws when no harvest
// address is configured — the caller (keeper) treats report-only mode as a
// skip, so reaching here without an address is a bug, fail loud.
export async function executeHarvestSweep(
  owner: string,
  usdgUnits: number,
): Promise<{ transferSignature: Signature; withdrawSignature: Signature }> {
  const destination = harvestAddress()
  if (!destination) throw new Error('FIMS_HARVEST_ADDRESS is not configured')
  if (!(usdgUnits > 0)) throw new Error('harvest sweep with zero units')

  // 1. Withdraw from Kamino — same verified instruction pipeline as the
  // unwind path.
  const payload = await buildKaminoInstructionsPayload('withdraw', usdgUnits, owner)
  const withdrawIxs = asInstructionList(payload).map(toInstruction)
  await assertSafeYieldInstructions('kamino', withdrawIxs, address(owner))
  const withdrawSignature = (await sendCustodialTransaction(withdrawIxs)) as Signature

  // 2. Transfer custody → harvest address, ATA created idempotently, debit
  // declared to the guard. USDG is Token-2022 — mintProgram resolves it.
  const signer = await custodialSigner()
  const mint = address(USDG_MINT)
  const program = await mintProgram(mint)
  const source = await custodialAta(mint, signer.address, program)
  const target = await custodialAta(mint, address(destination), program)
  const rawAmount = BigInt(Math.floor(usdgUnits * 1e6))
  const instructions = [
    getCreateAssociatedTokenIdempotentInstruction({
      ata: target,
      mint,
      owner: address(destination),
      payer: signer,
      tokenProgram: program,
    }),
    getTransferCheckedInstruction(
      {
        amount: rawAmount,
        authority: signer,
        decimals: 6,
        destination: target,
        mint,
        source,
      },
      { programAddress: program },
    ),
  ]
  const debits = new Map([[source, rawAmount]])
  const transferSignature = (await sendCustodialTransaction(instructions, { maxDebits: debits })) as Signature

  return { transferSignature, withdrawSignature }
}
