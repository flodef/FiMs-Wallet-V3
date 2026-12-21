# Deploying `fims-strategy`

Program id: `AtmC4gPAEZ1r4fD698mDaCpGEC5WZN5f4z55zscsdVmS`
IDL: `target/idl/fims_strategy.json` (regenerated on build)

## 0. Prerequisites

- rustup — `rust-toolchain.toml` pins `1.98.1` + `clippy`/`rustfmt`
- Solana platform tools (provides `cargo-build-sbf`):
  `sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"`
- `solana` CLI on the same PATH, a funded deployer keypair
  (`--url` picks the cluster; ~2–3 SOL for mainnet program+buffer rent)
- **Program keypair** `target/deploy/fims_strategy-keypair.json` — it IS the
  program id. Do not lose it, never commit it.
- No `anchor` CLI needed: everything below is `solana` + `cargo` + `bun`.

## 1. Build

```bash
cd solana-programs
cargo-build-sbf --arch v3    # target/deploy/fims_strategy.so
```

`--arch v3` is mandatory — the default v0 ELF is rejected by Agave 4.x
runtimes. Verify: `file target/deploy/fims_strategy.so` → ELF 64-bit.

## 2. Localnet verify

```bash
solana-test-validator --reset --ledger test-ledger &
# from the repo root, after deploying the local build:
bun solana-programs/tests/poc-local.ts   # initialize + PoC flows
```

## 3. Deploy

```bash
solana program deploy target/deploy/fims_strategy.so \
  --program-id target/deploy/fims_strategy-keypair.json \
  --url <cluster-rpc-url> \
  --with-compute-unit-price 5000
```

First deploy and upgrades are the same command — the keypair decides.
`declare_id!` in `lib.rs` must keep matching the keypair's pubkey.

## 4. Initialize (once, before authority transfer)

`initialize` is upgrade-authority-gated — call it with the deployer key right
after the deploy, from a bun script modelled on `tests/poc-local.ts` (init
block, lines ~125-185): discriminator `disc('initialize')`, accounts payer +
`state` PDA (`seeds = ["state"]`), `InitializeArgs` = admin, delegate,
guardian, treasury, allowed_programs, member_whitelist, strategies (including
the Kamino program/market/reserve fields), decimal-aware mint_pairs, SOL caps,
and per-mint token_caps.

Until `initialize` runs, the program has no `state` account — `/fims/strategy/*`
routes return "not initialized".

## Pre-mainnet checklist

- Move the FSOL/FLiP mint and freeze authorities off the admin EOA before those mints back member shares/collateral.
- Put the program upgrade authority behind a Squads multisig with a timelock; initialize first, transfer authority last.
- Assign a guardian who watches the cron-job.org monitor alert and can pause immediately.
- Fund the vault with enough SOL for the one-time Kamino obligation/farm rent (bounded on-chain by `KAMINO_INIT_MAX_LAMPORTS`).
- Configure mint pairs in both directions needed for entry and exit, with decimal-aware floors and conservative caps.
- Run a mainnet-clone local validator fork through `jl_operate` deposit/borrow and `kamino_init` + supply before production activation.

## Pre-mainnet bootstrap procedure

### 1. Create the Fluid positions OUTSIDE the program

`init_position` must be signed by the future position owner — the vault PDA
cannot sign anything externally, and the delegate cannot pay for it either
(unlike the tick/branch setup instructions, whose first account is a
payer-only signer with no authority; those the delegate pays and sends
top-level ahead of the `operate`). Positions are therefore created by hand:

1. From any wallet, open a fresh position in the target Fluid vault (Jupiter
    Lend UI or a one-off script against the vaults program).
2. Transfer the position NFT to the vault's canonical NFT ATA — the
    associated token account of the vault PDA (`seeds = ["vault"]`) for the
    position NFT mint under the SPL token program.
3. Only then `schedule_config` / `apply_config` the strategy with that
    `position_id` (remember the 48h timelock).

⚠️ The position must have **no pre-existing debt**: the program's debt
ceiling only covers program-originated principal — debt transferred in with
the position is invisible to it and would sit outside every cap.

### 2. Kamino leg

- No lookup table is ever created for the vault: KTX plans may include an
  address-lookup-table create instruction, which the keeper drops silently,
  and the `user_lookup_table` arg of `init_user_metadata` is rewritten to the
  zero pubkey before wrapping. The value is only stored in the klend
  UserMetadata account and is never read by the deposit/withdraw instructions.
- klend rent (user metadata, obligation, obligation farm) is fronted by the
  delegate and charged to the vault's SOL window — the program bounds it at
  `KAMINO_INIT_MAX_LAMPORTS`.

### 3. Mint pairs and the unwind path

- Configure **both** swap directions as mint pairs — borrow→stable **and**
  stable→borrow — or the unwind path stalls: entry swaps borrow→stable, the
  unwind swaps stable→borrow to repay the debt.
- The keeper unwind only works with a Kamino leg: the stable inventory lent
  on Kamino is the repayment source. A strategy without a configured Kamino
  market/reserve can never unwind.

## 5. Transfer the upgrade authority → Squads multisig (post-verify)

```bash
solana program set-upgrade-authority AtmC4gPAEZ1r4fD698mDaCpGEC5WZN5f4z55zscsdVmS \
  --new-upgrade-authority <squads-multisig-vault> \
  --url <cluster-rpc-url>
```

Only after this is `initialize` unreachable — order matters (docs
`security-remediation.md`: the transfer is the last manual step).

## Ops notes

- The cron keeper (`/api/fims/strategy/delegate-run`, every minute) tolerates a
  brief deploy window — retries handle dropped txs.
- `cargo update -p anchor-lang` for SDK bumps; redeploy = same build+deploy.
- Keep the deployed bytecode reproducible: always deploy from a clean tree.

## Deployed instances

### devnet (smoke test, anchor-lang 1.2.1 — 2026-10-12)

- Program: `AtmC4gPAEZ1r4fD698mDaCpGEC5WZN5f4z55zscsdVmS` ✅ executable
- ProgramData: `7pbBfodizcoRTUUTzjMzWeJTPBYdzitufVEMe2qRyS43`
- Upgrade authority: `GyU9ZpTL3ce8kfS6XSpoiXaiiGb9svJfFEWer33SMmPS`
  (throwaway test wallet — `~/.config/fims/devnet-test-wallet*.json`)
- `initialize` ✅ (sig `2sWopNGAqJHM…`): admin+guardian = test wallet,
  delegate = `EgLm7eFGry44VQTsxbHRcb5QK4NW9BRSSt7xn1dLUz2r` (API keeper hot
  key — derived from `STRATEGY_DELEGATE_KEYPAIR`), treasury = FiMs treasury,
  `state` PDA `2uvpWqWtMtj9ccRLv7TdheLA9eT3xfWvG6PnZEyEjz6X`
- Whitelists empty on purpose: no Fluid positions exist on devnet — this
  instance is a deploy/initialize rehearsal, not a working strategy.

### mainnet — not deployed yet

Deploy once the strategy feature is finalized (one paid deploy ~3–5 SOL,
then the Squads authority transfer).
