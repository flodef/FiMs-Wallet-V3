# Adversarial Security Review — fims-strategy (Solana/Anchor)

You are an elite Solana security researcher performing a **read-only adversarial audit**. Your only job is to find concrete ways to steal, trap, or destroy user funds. Do NOT write or modify code. Do NOT report style issues, gas optimizations, or general best practices. Every finding must be a concrete attack with an executable path, or a concrete gap in the defense model.

## Scope

- **Primary target**: `programs/fims-strategy/src/lib.rs` (single file, ~2088 lines — read ALL of it)
- Context: repo-root `AGENTS.md`, `tests/poc-local.ts`, `../../apps/api/src/strategy-delegate.ts` (the keeper that drives the delegate key), `../../apps/api/src/custodial-products.ts` (share lifecycle), `DEPLOY.md`

## What the program is (verify, don't trust)

A PDA vault backing wrapped tokens FSOL/FLiP with leveraged yield positions: members deposit JLP/JupSOL collateral, receive pre-minted share tokens 1:1 in base units; a hot **delegate** key (automated keeper) deploys collateral into Jupiter Lend borrow positions (vaults 50/52), borrows USDT, swaps, supplies USDG to Kamino. All delegate operations replay a delegate-supplied CPI on whitelisted programs and enforce **post-conditions** afterwards. Exits (`payout`/`payout_token`) are delegate-signed only, member-whitelisted, and capped per-tx and per rolling 24h. Governance changes are timelocked 48h; a guardian can pause (never unpause) and veto pending changes.

## Assets at risk

Net vault value: collateral supplied in Jupiter Lend positions + Kamino USDG supply + idle tokens in vault ATAs + vault SOL pool, minus position debt. Also: members' un-issued `pending` deposits, and the pre-minted FSOL/FLiP inventory held by the vault.

## Threat models — in priority order

1. **Delegate key compromised** (hot key, highest probability). The attacker can call `jl_operate`, `kamino_flow`, `swap`, `payout`, `payout_token`, `issue_shares`, `sweep` with arbitrary arguments and arbitrary remaining accounts. Assume they are a whitelisted member or collude with one.
2. **External attacker with no keys** — exploit a program bug (account validation, arithmetic, state machine) to bypass one or more post-conditions.
3. **Malicious admin** (without guardian) and **admin + guardian** together.
4. **Malicious member** — attacks through the deposit/share-issuance path (donation/fee-on-transfer tricks, decimal tricks, ATA substitution).
5. **Upstream protocols** (Jupiter Lend/Fluid vaults, Kamino) are honest TODAY but upgradeable: account layouts may drift, new instructions may appear. The position account is parsed at hardcoded offsets (71 bytes, supply@55, debt@63) — what breaks if that assumption dies?
6. **Economic/MEV attacks**: sandwiching keeper transactions, oracle manipulation cascades, forced liquidations, share-price manipulation.

## Defense inventory — try to defeat EACH one, explicitly

- Post-CPI balance/position assertions (`assert_delta`, `assert_delta_exact`, `assert_declared` with its 1% + abs-floor tolerance — can the tolerance itself be skimmed repeatedly?)
- Position accounting cross-check against Fluid's own position PDA (supply/debt fields)
- ATA health checks (owner = vault, no delegate, no close authority) — including ATAs created DURING the CPI
- Undeclared-ATA snapshots — only accounts in `remaining_accounts` are snapshotted. What about vault ATAs NOT passed in the transaction? Can value leak through an account never included?
- Vault lamports/owner/data_len integrity around the CPI — signer privilege propagates through chained CPIs: is anything reachable that neither the token checks nor the lamport check sees?
- `cpi_whitelisted` conventions: callee program is the LAST remaining account, vault is the forced signer. Account substitution, duplicate accounts, malicious look-alike accounts, wrong-program ATAs (SPL vs Token-2022 derivations).
- Rolling-window caps (`spend_window`, hourly buckets, `window_start_hour` rollover) — off-by-one, wraparound, negative elapsed, hour-boundary double-spend.
- Debt ceiling `max_debt` — enforced on `dustDebtAmount`; does dust debt capture total debt on Fluid?
- Timelock/guardian governance — race conditions, one-pending-at-a-time, `accept_admin` flow.
- `initialize` upgrade-authority gate.
- Reentrancy: can a whitelisted program re-enter fims_strategy mid-CPI (self-CPI is possible on Solana)? Delegate-signed instructions need a real delegate signature — but what state is mid-transaction inconsistent if reentered?

## Specific hypotheses to confirm or refute (from a prior review — challenge them, don't accept them)

1. **No member exit exists**: payouts require the delegate signature. During a hostile 48h takeover members cannot exit on-chain. Quantify the real-world impact and whether any on-chain escape exists (e.g. selling shares). Is this acceptable or a critical design gap?
2. **Unbounded mint pairs** (`max_deviation_bps = 0`): the delegate can set `min_out = 1` and burn up to the pair's `daily_cap` input units per day through worthless fills. Confirm exact math; check whether near-equivalent pairs with deviation > 0 can still bleed (cap × deviation per day).
3. **Tolerance skimming**: `assert_declared` tolerates 1% (or abs floor) mismatch between declared and actual position deltas. Can a delegate repeatedly skim within tolerance? Trace exactly where excess/deficit value lands in each direction.
4. **Liquidation engineering**: delegate borrows to `max_debt`, mismanages collateral, external liquidators seize at penalty. Quantify the maximum destructible value, whether the attacker can profit (e.g. by self-liquidating through a second account), and whether guardian pause stops it (hint: liquidation doesn't need the program).
5. **Share-accounting attacks**: the 1:1 issuance is enforced per base units, not per value. With pre-minted inventory in the vault, can shares be issued against value that is later withdrawn/lost, diluting other members? What happens on partial liquidations — who eats the loss, is there socialization?
6. **Deposit clamping**: `amount` is clamped to the member ATA balance. Any abuse (frontrunning deposits, griefing `pending` accounting)?
7. **`issue_shares` race**: `pending` is reduced before transfer; is there any path where pending is consumed without shares delivered, or shares delivered twice?

## Method — mandatory

1. Read the ENTIRE lib.rs before writing anything. Map every instruction: caller constraints, account constraints, handler logic, post-conditions.
2. For each defense in the inventory: construct the strongest attack you can against it. If it holds, say WHY in one sentence (this proves you tested it).
3. Check all arithmetic: i64/u64/i128 casts, saturating ops, negative-to-unsigned wraps, tolerance math, the hourly-bucket window logic.
4. Check every Anchor constraint vs handler re-validation mismatch.
5. Check Token-2022 specifics: transfer fees (does `transfer_checked` deliver less than `amount` — and which flows assume exact delivery?), permanent delegates (USDGO!), frozen accounts.
6. Cross-check hardcoded layout assumptions (position account offsets, SPL token account offsets) against reality.
7. Review the keeper (`strategy-delegate.ts`) for assumptions the program relies on but doesn't enforce.
8. State explicitly what you could NOT verify (off-chain keeper logic, upstream program internals) — unknowns are findings too.

## Output format

For each finding, ordered by severity (Critical / High / Medium / Low):
- **Title** — one line
- **Attack path** — numbered steps, concrete (accounts, instructions, amounts)
- **Preconditions** — what the attacker must control
- **Impact** — quantified loss in the best case for the attacker
- **Likelihood** — realistic assessment
- **Fix** — one concrete recommendation
- **Evidence** — file:line references

Then: a **defense scoreboard** — every defense in the inventory marked HELD / PARTIAL / BROKEN with one line each. Then: **verified-safe list** (attacks you tried that provably fail). Then: **unverifiable assumptions**. No executive summary fluff. Be brutal: if the correct verdict is "this design loses everything in scenario X", say it.
