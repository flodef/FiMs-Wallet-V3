<!-- cspell:ignore Jérémie jeremie jérémie sparkline -->

# Agent Guidelines for FiMs Wallet

## Product directive — v1 parity is the floor

**v3 = v1 + more features (wallet, exchange, multi-wallet, meetings, votes…), never less.**
The v1 UI richness is the accepted baseline — do not reinvent or simplify it away. When building simple-mode pages, port the v1 presentation first (asset rows with logo/price/invested/gains/units/value, volatility+risk lines, yields), then extend. Delivering less than v1 is not acceptable to the user.

## Simple mode (feature-simple)

- Beginner shell at `/#/simple` — 5 bottom-nav tabs: account / invest / transactions / community (FiMs) / profile. Expert mode = the existing portfolio/fims shell, worked on later.
- `uiMode` setting governs routing: only explicit `simple` users land on `/simple` for now (rollout guard in IndexRedirect); when the mode is feature-complete the default flips so unset users get simple and expert becomes opt-in.
- Reuse the existing data hooks (`useFimsMember`, `useFimsMemberSummary`, `useFimsTransactions`, `computeFimsPositions`) — never duplicate ledger math.
- i18n keys must be statically visible for the extractor — no dynamic indexing `t(($) => $[key])`, it silently wipes translations.
- Member avatars: display ready in `simple-ui-avatar.tsx` (initials gradient → Gravatar → uploaded photo). Upload/crop pipeline ported from the staffing app (the crop-modal pattern) but **needs the users.email + users.avatar columns — migration pending the January Neon reset**, then API endpoints + Supabase storage wiring.

## Deployment & Infrastructure

- **The app deploys on Vercel** (project `fims-wallet-v3`, git-linked to `flodef/FiMs-Wallet-V3` — a push to `main` auto-deploys production; never use `vercel --prod`): the catch-all `api/[...path].ts` forwards `/api/*` to the Effect HttpApi (`apps/api`) and `apps/web` builds to static. `server.ts`, `railway.json` and `apps/api/wrangler.jsonc` are legacy from the Railway interlude (trial expired 2026-12-17) — do not delete blindly, but never suggest `wrangler deploy` or Railway commands. Env vars live in the Vercel project settings — note the CLI masks them as `[SENSITIVE]` on `vercel env pull`, so hash comparisons against pulled values are meaningless. `RATE_LIMIT_IP_HEADER` must stay UNSET on Vercel so the default `x-vercel-forwarded-for` applies (Railway needed `x-forwarded-for`; copying it over would make rate limiting spoofable). Meeting audio lives in Supabase object storage (see the media paragraph in the env-var bullet).
- **Single Neon Postgres database** shared by all environments (`DATABASE_URL` in `apps/api/.env` IS the production DB). Apply drizzle migrations directly and verify by querying — do not ask the user to check.
- **cron-job.org**: API key in the pass store at `cron-job-org/api-key`. Keeper automation jobs: "FiMs Strategy Keeper (prod)" (`8587518`, POST `/api/fims/strategy/delegate-run` — also settles queued `awaiting_liquidity` redeems and reconciles tontine donations) and "FiMs Strategy Monitor (prod)" (`8587519`, GET `/api/fims/strategy/status`, failure alerts on). Both point at `https://wallet-v3.fims.fi` (canonical domain). **Cadence is HOURLY and aligned (keeper minute 6, monitor minute 8), never every-5-min**: each hit wakes the Neon compute for at least the 5-minute suspend window, and 5-min crons kept it awake 24/7 — at 0.25 CU that is ~180 CUh/month against the ~191.9 free-tier quota, which is what exhausted the `fims-wallet` project quota on 2026-12-17 and suspended the production database. One aligned wake window per hour costs ~15 CUh/month instead. When the strategy program goes live and needs tighter cadence, revisit the compute budget first (or pay for Neon). Until the strategy program is deployed+initialized on mainnet, the keeper pass reports `skipped: 'program not initialized'` and only runs the housekeeping tasks (redeem settlement, tontine reconcile, price/member syncs) — `strategyHealth` treats the missing state account as pre-deploy rather than an issue, so the monitor still watches the freshness/quote canaries.
- **Security-relevant env vars** (all parsed fail-closed — malformed values throw, they never silently disable a guard): `FIMS_WRAPPED_PRICE_BREAKER`, `FIMS_WRAPPED_MEMBER_DAILY_UNITS`, `FIMS_WRAPPED_GLOBAL_DAILY_UNITS`, `FIMS_EURO_FLOAT`/`FIMS_USD_FLOAT`, `FIMS_YIELD_EXTRA_PROGRAMS` (treat as a code change — it widens the custodial CPI allowlist), `RATE_LIMIT_IP_HEADER` (single trusted edge header for rate limiting, default `x-vercel-forwarded-for`) — when the Neon-backed rate-limiter write fails on an infrastructure error, the chain RPC relay falls back to a per-instance in-memory quota (`chain-fallback-quota.ts`, 60 calls/IP and 600 calls globally per 10-min window, batches of `getBalance`/`getTokenAccountsByOwner` only; any other method or non-infra failure stays fail-closed), `FIMS_VERIFY_RPC_URL` (second independent RPC — when set, deposits must produce identical payer+deltas on both providers before the ledger credits them), `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (meeting-audio object storage, bucket `fims-meetings` — private, overridable via `FIMS_MEDIA_BUCKET`) and `FIMS_MEDIA_SECRET` (≥32 chars, signs the private media URLs — rotate only with URL invalidation in mind — the production value was rotated 2026-12-19 and is mirrored locally at `~/.config/fims/media-secret` for end-to-end media testing). `FIMS_MEDIA_DIR` is the legacy volume backend (server.ts/Railway only). Media on serverless is byte-free: playback verifies the HMAC then 302-redirects to a short-lived signed Supabase URL (range/seeking native, verified live), and uploads PUT directly to a signed Supabase upload URL then confirm through `POST /fims/meetings/:id/upload-complete`, which stats the object (existence + exact size) before recording — object keys are server-generated `meeting-<id>-<hex>.<ext>` and the embedded id must match the row. Meeting audio is stored voice-compressed (AAC 48k mono ≈ 21 MB/hour). REST primitives are plain fetch — no supabase-js dependency. The 11 pre-2026 meeting audios are archived in the bucket under their original `FiMs Meeting <date>.<ext>` names (plus mega.nz backups): when the database is back they must be copied/renamed to the strict key pattern and the `meetings.audio_file` rows remapped — a small restoration script, not yet written. Also pending for the same restoration batch: member Jérémie never created a wallet — a custodial keypair was generated for him on 2026-12-22 (secret in the pass store at `fims/custodial-jeremie`, never displayed) and his canonical address must be set in the DB: find his row (`SELECT id, name, address FROM users WHERE name ILIKE '%jérémie%' OR name ILIKE '%jeremie%'`) — if it exists `UPDATE users SET address='93Y6ymA4U9f1vz8LAkZ5CCwE8NnQUaC3tZimNo4FJgv2', updated_at=now() WHERE id=<id>` (address is UNIQUE — verify no collision first); if he has no row, INSERT one with his exact sheet name (`INSERT INTO users (name, address) VALUES ('<name>', '93Y6ymA4U9f1vz8LAkZ5CCwE8NnQUaC3tZimNo4FJgv2')`). His FIMS are then transferred on-chain to that address and his member account credited in the sheet.

## Commands

- **Build**: `bun run build`
- **Lint**: `bun lint` / `bun lint:fix`
- **Type Check**: `bun check-types`
- **Test All**: `bun run test` / `bun run test:watch`
- **Single Test**: `bun run test <path/to/test.ts>`
- **Format**: `bun format` / `bun format:check`

## Code Style

- **UI components are hand-written**: no new UI/chart dependency without the user's agreement (supply-chain risk). Charts live in `packages/ui` (`ui-donut`, `ui-line-chart`, `ui-sparkline`, pure math in `chart-math.ts`), drawers in `ui-drawer`.

- **TypeScript**: Strict mode, consistent type definitions/imports
- **Formatting**: Biome (single quotes, 120 width, no semicolons, trailing commas)
- **Linting**: Biome
- **Naming**: camelCase variables/functions, PascalCase types
- **Error Handling**: Use `tryCatch` from `@workspace/core`
- **Testing**: Vitest globals, jsdom env, ARRANGE/ACT/ASSERT pattern
- **Imports**: Type imports separate, alphabetical sorting

## Dependency Update Guidelines

- Do not treat currently open Dependabot PRs as a complete source of truth; always compute the full eligible set before and after the update pass.
- Group Dependabot updates by explicit vendor or ecosystem patterns, not generic buckets.
- Keep workspace manifest `catalog:` references intact. If tooling rewrites a `catalog:` entry to a pinned version, restore `catalog:` and move the version bump to root `package.json` `catalog`.
- Match local dependency update behavior to Dependabot cooldown policy. With `cooldown.default-days: 5`, use `--minimum-release-age=432000` in update and verification commands.
- Run `bun check-types` after lockfile regeneration for dependency update batches.
- Use `bun update --latest --minimum-release-age=432000 -r` for the update pass, then require zero remaining rows from `bun outdated --minimum-release-age=432000 -r --no-progress` before calling it complete.

## Testing Guidelines

### Test Structure

All tests must follow this strict structure:

```typescript
describe("function-name", () => {
  beforeEach(async () => {
    // Clear database or reset state
  });

  describe("expected behavior", () => {
    it("should do something when condition is met", async () => {
      // Test implementation
    });
  });

  describe("unexpected behavior", () => {
    beforeEach(() => {
      vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should throw an error when something fails", async () => {
      // Test implementation
    });
  });
});
```

### Test Sections

1. **Expected Behavior**: Tests for normal operation and valid inputs
2. **Unexpected Behavior**: Tests for error handling, invalid inputs, and edge cases — must mock `console.log` in `beforeEach` and restore mocks in `afterEach`

Exception: `*.integration.test.ts` files may omit the `unexpected behavior` section when the test is a focused happy-path wrapper around an external service, RPC endpoint, or runtime integration and adding synthetic failure cases would expand the intended coverage. Keep the `expected behavior` section and ARRANGE/ACT/ASSERT structure.

### Test Pattern: ARRANGE/ACT/ASSERT

Every test must follow the ARRANGE/ACT/ASSERT pattern with explicit comments:

```typescript
it("should create a network", async () => {
  // ARRANGE
  expect.assertions(2); // REQUIRED: Explicit assertion count
  const input = testNetworkInputCreate();

  // ACT
  const result = await networkCreate(db, input); // REQUIRED: Results must be called result, result1, etc...

  // ASSERT
  expect(result).toBeDefined();
  expect(result?.name).toBe(input.name);
});
```

### Combined ACT & ASSERT

For error testing, ACT & ASSERT can be combined:

```typescript
it("should throw an error with an invalid key", async () => {
  // ARRANGE
  expect.assertions(1); // REQUIRED: Explicit assertion count
  const input = testNetworkInputCreate({
    // @ts-expect-error: Testing invalid input
    type: "invalid-type",
  });

  // ACT & ASSERT
  await expect(networkCreate(db, input)).rejects.toThrow();
});
```

### Key Requirements

1. **Explicit Assertions**: Every test MUST start with `expect.assertions(N)` where N is the exact number of assertions
2. **Comments**: All ARRANGE/ACT/ASSERT sections must have explicit comments
3. **Console Mocking**: Unexpected behavior tests must mock console.log to avoid noise
4. **Type Errors**: Use `// @ts-expect-error: Testing invalid input` for intentional type violations
5. **Clear Descriptions**: Test descriptions should clearly state what is being tested and under what conditions

## Security Rules

- **Never** use `dangerouslySetInnerHTML` (or `innerHTML`, `document.write`, `eval`) with anything other than static markup bundled at build time. The only existing exception is `apps/web/src/landing/landing-page.tsx`, which injects a build-time HTML asset — any new usage needs an explicit justification comment and a biome-ignore.
- **Never** put user signing keys server-side: no private keys, seeds, mnemonics, or decrypted wallet secrets in `apps/api`, env vars, the database, or logs. Signing happens client-side only. The single documented exception is `CUSTODIAL_KEYPAIR` (apps/api custodial service) — mint authority + custody wallet for the wrapped FiMs products, a deliberate hot key that must never be extended to user funds.
- **Never** log or persist decrypted key material; clear cached CryptoKeys on lock and on failed unlock.
- When rendering external data (token metadata, memos, transaction labels, Solana Pay fields, dApp-provided strings), rely on React escaping — no manual HTML injection.
- New send/transfer recipients must stay visible by name when known (account name, bookmark label, `fims-known-recipients.ts` registry); unknown recipients must keep the `sendConfirmUnknownRecipient` warning. The same labeling applies to dApp signing prompts (`feature-request`), where `analyze-wire-inspection` must run before any transaction signature.

## Devnet Testing

- A funded throwaway devnet wallet exists for live devnet verification: `GyU9ZpTL3ce8kfS6XSpoiXaiiGb9svJfFEWer33SMmPS`.
- Its keypair lives locally at `~/.config/fims/devnet-test-wallet.json` (never committed). Top it up via the user or a faucet when drained — do not regenerate a new one.
- Jupiter APIs are mainnet-only: swaps/quotes cannot be E2E-tested on devnet, only account-level flows (mint/ATA creation, transfers).

## FiMs Ledger Conventions

- The `transactions` table is the single source of truth (spreadsheet is legacy input only).
- Every `type='donation'` row MUST carry `donation_target`: `'tontine'` means the gifted token physically sits in the tontine wallet; `'association'` (or another organism name) means an external donation.
- `donation_amount` is a gift ON TOP of `amount` on an outflow row (`amount < 0`): extra token units sent to `donation_target`, priced at the row's implied rate `|movement + cost| / |amount|` (`|movement + cost|` = gross value before fee). Lets one row carry e.g. a withdrawal + tontine share + operating fee. Pure donations keep it NULL; rejected on `donation`/`payment`/`tontine` rows.
- Reconciliation invariant: for each token, `SUM(COALESCE(donation_amount, amount)) WHERE donation_target='tontine'` must equal the on-chain balance of the tontine wallet `Fe1RpesrtYMJdjwbNXtpVCDNpnFvk6jSic3sJd2aCBng`. Verified after the 2026-11-24 reconciliation: FSOL 0, FiMs 92.9, FLiP 0.
- The API rejects donation creation without `donationTarget` (400), and `donationAmount` without `donationTarget` / not positive / on an inflow or `donation`/`payment`/`tontine` row (400).
- Current values (token prices, member total/gains/tontine debt) come from the Google Sheet — `tokens.value` and `user_historic` lag it by days. Read it via `sheets.googleapis.com/v4/spreadsheets/{GOOGLE_SPREADSHEET_ID}/values/{Tab}!{range}?valueRenderOption=UNFORMATTED_VALUE&key={GOOGLE_API_KEY}` (env in `apps/api/.env`, header `Referer: https://www.fims.fi`). Tabs: `Tokens` (live prices), `Portfolio` (legacy id ↔ member), numeric tabs = per-member history (newest row first, col I = Total). The `Price` tab in that spreadsheet is an IMPORTRANGE mirror of spreadsheet `1enXnuwZExO92B5FxPB8s2Rhqlxl1p9nUY9tRaHtV1kI` (`Price!A:Z`) — never write into the mirror (static cells block the array expansion and collapse all deep rows); write price backfills into the SOURCE spreadsheet instead. OAuth write access: `bun ~/.config/gsheets/sheets.ts api GET|POST <path>` (token in `~/.config/gsheets/token.json`); historical prices from DefiLlama `https://coins.llama.fi/prices/historical/{unixts}/coingecko:{id}` (use noon timestamps), EUR conversion via the row's own EURC rate.

## Tontine carve on member operations

- A member owes `tontineRate` of the **realized gain** of every outgoing operation (`computeFimsRealizedCarve` in `fims-realized.ts`): gain = units out × (current price − cost basis), taken in kind on the sent mint — deducted from the sent amount, never on top. Partial exits only pay on the units leaving; a sale at or under cost carves 0 with no carry-forward; plain sends count as realizations priced at the current market value. There is no standing debt and no exit rule.
- The cost basis (PRU) per mint comes from `computeFimsCostBasisEur` (`useFimsRealized`): exact ledger basis for protocol tokens, reconstructed from on-chain stable-priced swap legs for every other mint. A mint with no priced inflow reports `null` → basis treated as 0 (whole value = gain), so the rule cannot be dodged by hiding cost. While the basis is incomplete (ledger rows loading or chain backfill unfinished) outgoing ops stay held.
- The operating fee is charged in kind on the sent mint (`computeFimsSendSplit`) — a second carved recipient to `FIMS_TREASURY_ADDRESS`. No SOL is required from the sender.
- Plain sends carry carve+fee as extra recipients in the same tx (`getSendExtraRecipients` in `fims-modals.tsx`); swaps append the pot transfer to Jupiter's instructions (`useFimsSwap`, `useFimsStrategySwap`, `useFimsSwapTo` — all on `/swap/v2/quote` + `/swap/v2/swap-instructions` since Metis `/swap/v1` is deprecated). Swaps build at the highest version the signer advertises (`getAccountTransactionVersion`): v1 for local keypairs and v1-capable wallets, v0 as fallback; v1 drops ALTs and carries CU/loaded-accounts limits in the message config (estimated by `estimateAndSetResourceLimitsFactory`).
- Sends to the treasury or the pot are exempt (donation), as are Solana Pay requests and trigger/limit orders (exact-amount or keeper-settled — the carve cannot ride along).

## On-chain strategy program (`solana-programs`)

- The vault is delegate-driven but post-conditioned: every whitelisted CPI is verified AFTER the call. Declared vault-ATA outflows must match exactly; declared inflows may only be short by `INFLOW_TOL` (10 base units). ATA health, undeclared-account integrity, vault ownership/data length, and the callee allowlist still apply — never weaken them.
- Each protocol op pins both program and discriminator before signing: `jl_operate` only calls the configured Fluid vaults program's `operate`; `kamino_flow`/`kamino_init` only call the configured klend program and the whitelisted klend instructions; `swap` may not target either protocol program. Fluid metas pin the vault, recipient/refund accounts, position PDA, NFT ATA, and disable claim accounts; Kamino metas pin market, reserve, owner, and vault token accounts.
- `jl_operate` declares the exact collateral/debt deltas and forbids i128 min/max modes. Program-originated borrow principal is tracked in `strategy_debt` and capped by `max_debt`; repayment decreases it saturating. It deliberately excludes pre-existing debt and interest.
- Kamino setup is a separate `kamino_init` op. It is the only CPI allowed to drop vault lamports, capped at `KAMINO_INIT_MAX_LAMPORTS` and charged to the SOL spending window.
- SPL Token **and** Token-2022 are supported (FLiP is T22). ATA derivations take the mint's actual token program — `require_ata_owned` resolves it from the account's own `owner` field; mint-side (`share_mint.owner`) when the ATA doesn't exist yet. Client builders resolve the program via `mintTokenProgram` — never hardcode the legacy program for FLiP paths. Deposit rejects dangerous T22 mint extensions (permanent delegate, non-transferable, default frozen state, hooked transfers with a hook program; transfer fees on share mints).
- Rolling 24h windows use hourly buckets keyed `hour % 24`; `window_start_hour` is the oldest still-counted hour. Clearing expires only hours `[ws, now-24]` — clearing more degrades the cap to per-hour. (`elapsed < 24` must yield `stale = 0` — a negative `i64` cast to `usize` wraps and hangs the program on-CU.)
- Each `MintPair` carries decimal-aware `from_decimals`/`to_decimals`, `daily_cap` (input units / 24h), and `max_deviation_bps`. The deviation floor scales amounts across unlike decimals, so JLP(6)→FLiP(9)-style pairs are not treated as 1:1 base units.
- Token payouts/sweeps use per-mint `token_caps` (`MAX_TOKEN_CAPS = 4`), not one global token cap. Every strategy collateral/share mint is never payable, enforced when either config side changes and again at runtime; sweeps additionally exclude strategy assets.
- `MAX_MINT_PAIRS = 8` — larger pushes `StrategyState::SPACE` past the 10,240-byte CPI-init limit and `initialize` can never create the account.
- Members can always exit while paused: `cancel_deposit` refunds unissued pending collateral, and `redeem_shares` returns issued shares for collateral within the idle-minus-pending reserve. Share mints may have up to 9 more decimals than collateral (`share_dec >= col_dec`); issuance/redemption scale by that power of ten.
- Pause means deleverage-only: collateral/debt-reducing Fluid operates, Kamino withdraws, deviation-bounded swaps, `cancel_deposit`, and `redeem_shares` remain available; deposits, issuance, payouts, sweeps, Kamino supply/init, and leverage-increasing ops stay blocked.
- Every dangerous change is timelocked 48h via `schedule_config`/`apply_config`: whitelists, strategies, caps, mint pairs, token caps, **treasury, delegate, guardian and admin** (no instant `set_delegate`/`propose_admin` — a compromised delegate/admin is handled by `guardian_pause` first, then the scheduled rotation applies while frozen; admin handover additionally needs the new admin's `accept_admin` signature). Only one pending change at a time (`pending.is_none()`), pending changes expire after 7 days, admin retracts via `admin_cancel_pending` (which also clears `proposed_admin`), guardian vetoes via `guardian_cancel_pending`. Treasury/delegate/admin/guardian must not be `Pubkey::default()`.
- Build for mainnet/localnet with `cargo-build-sbf --arch v3` — the default v0 ELF is rejected by the Agave 4.1 runtime.
- `initialize` is upgrade-authority-gated: deploy upgradeable, initialize BEFORE transferring the upgrade authority (target: the Squads multisig).
- The delegate tip is mandatory on `deposit`: `MIN_TIP = 0.0005 SOL` (funds ~100 keeper tx, self-financing), `MAX_TIP = 0.01 SOL` (fat-finger bound). No priority fees — the cron retries dropped transactions.
- The keeper is balance-driven and idempotent: it first issues shares for pending deposits, then places only idle collateral above `STRATEGY_FLOAT_BPS` of the estimated total collateral, swaps residual borrow-mint inventory to stable, initializes Kamino through `kamino_init` when needed, and supplies idle stable. Provider instructions are validated locally (program, discriminator, declared deltas/accounts) before wrapping.
- `/fims/strategy/status` also watches position-account health (owner, size, embedded NFT mint), scheduled config changes, and proposed admin rotations — upstream drift or governance stuck in flight shows up as unhealthy there.

