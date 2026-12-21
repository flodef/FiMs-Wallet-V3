use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::solana_program::pubkey::Pubkey;
use anchor_lang::solana_program::system_instruction;

declare_id!("AtmC4gPAEZ1r4fD698mDaCpGEC5WZN5f4z55zscsdVmS");

// ---------------------------------------------------------------------------
// FiMs strategy vault
//
// A program-owned vault (PDA) that holds the leveraged positions backing FSOL
// and FLIP: Jupiter Lend borrow positions (vault 52 JUPSOL/USDT, vault 50
// JLP/USDT) and Kamino OnRe USDG supply. A delegate key — an automated
// operator — drives every operation, but value can only loop
// `vault ATA -> whitelisted protocol -> vault ATA`.
//
// Security model — post-conditions, not trust:
//   * every protocol instruction is checked AFTER the CPI: token balances
//     must have moved in the declared direction and amount, position NFTs
//     must still be vault-owned, vault ATAs must stay healthy (owner = vault,
//     no delegate, no close authority)
//   * the only exits to arbitrary destinations are `payout`/`payout_token`,
//     capped per-tx and over a rolling 24h window, destination allowlisted
//   * `sweep` can only pay the hardcoded treasury
//   * a compromised delegate key can therefore not route funds to itself:
//     every direction of flow is asserted, not assumed
//   * governance: every dangerous change — including admin rotation — goes
//     through the 48h timelock; a guardian role can pause (but not unpause)
//     and veto a pending change for fast incident response
// ---------------------------------------------------------------------------

// SPL Token program and Associated Token Account program — hardcoded so the
// delegate can never point derivations at a look-alike.
pub const TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
// Token-2022 mints (e.g. FLiP) derive their ATAs under this program — the
// vault supports both, resolved per account via its program owner.
pub const TOKEN_2022_PROGRAM_ID: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const ATA_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SYSTEM_PROGRAM_ID: Pubkey = pubkey!("11111111111111111111111111111111");

const ADMIN_TIMELOCK_SECS: i64 = 48 * 3600;
const PENDING_EXPIRY_SECS: i64 = 7 * 24 * 3600;
const HOUR_SECS: i64 = 3_600;
const INFLOW_TOL: u64 = 10;
const KAMINO_INIT_MAX_LAMPORTS: u64 = 50_000_000;
const MAX_TOKEN_CAPS: usize = 4;
const MAX_ALLOWED_PROGRAMS: usize = 16;
const MAX_MEMBERS: usize = 64;
const MAX_STRATEGIES: usize = 4;
// 8 pairs keeps StrategyState::SPACE under the 10,240-byte CPI-init limit —
// account creation via inner instruction cannot realloc more than that.
const MAX_MINT_PAIRS: usize = 8;
// The delegate tip is the keeper's only revenue: the minimum makes it
// mandatory (no free-riding a placement pass), the maximum bounds a
// fat-fingered client at ~€2 so a deposit can never silently drain more.
const MIN_TIP_LAMPORTS: u64 = 500_000; // 0.0005 SOL — expected tip
const MAX_TIP_LAMPORTS: u64 = 10_000_000; // 0.01 SOL — fat-finger bound

// SPL Token account layout offsets (165 bytes).
const TA_OWNER: usize = 32;
const TA_AMOUNT: usize = 64;
const TA_DELEGATE_TAG: usize = 72;
const TA_STATE: usize = 108;
const TA_CLOSE_AUTH_TAG: usize = 129;
const TA_INITIALIZED: u8 = 1;

// Fluid vaults Position account (bytemuck packed, 71 bytes total):
//   disc(8) vaultId u16@8 | nftId u32@10 | positionMint pubkey@14
//   isSupplyOnly u8@46 | tick i32@47 | tickId u32@51
//   supplyAmount u64@55 | dustDebtAmount u64@63
const POSITION_LEN: usize = 71;
const POSITION_MINT_OFF: usize = 14;
const OPERATE_DISC: [u8; 8] = [217, 106, 208, 99, 116, 151, 42, 135];
const KLEND_DEPOSIT_DISC: [u8; 8] = [216, 224, 191, 27, 204, 151, 102, 175];
const KLEND_WITHDRAW_DISC: [u8; 8] = [235, 52, 119, 152, 149, 197, 20, 7];
const KLEND_INIT_USER_METADATA_DISC: [u8; 8] = [117, 169, 176, 69, 197, 23, 15, 162];
const KLEND_INIT_OBLIGATION_DISC: [u8; 8] = [251, 10, 231, 76, 27, 11, 159, 96];
const KLEND_INIT_FARMS_DISC: [u8; 8] = [136, 63, 15, 186, 211, 152, 168, 164];

#[program]
pub mod fims_strategy {
    use super::*;

    /// One-time setup, restricted to the program's upgrade authority: nobody
    /// can front-run the deployment and take admin of the vault.
    pub fn initialize(ctx: Context<Initialize>, args: InitializeArgs) -> Result<()> {
        // The ProgramData account is the PDA of the upgradeable loader for
        // this program — proves it describes THIS program.
        let (expected_pd, _) = Pubkey::find_program_address(
            &[crate::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        );
        require!(
            ctx.accounts.program_data.key() == expected_pd,
            StrategyError::BadProgramData
        );

        let data = ctx.accounts.program_data.try_borrow_data()?;
        // UpgradeableLoaderState::ProgramData = variant u32 3, slot u64,
        // then Option<Pubkey> upgrade authority (u8 tag + 32 bytes).
        require!(data.len() >= 45, StrategyError::BadProgramData);
        require!(
            u32::from_le_bytes(data[0..4].try_into().unwrap()) == 3,
            StrategyError::BadProgramData
        );
        require!(data[12] == 1, StrategyError::BadProgramData);
        let authority =
            Pubkey::try_from(&data[13..45]).map_err(|_| StrategyError::BadProgramData)?;
        require!(
            authority == ctx.accounts.payer.key(),
            StrategyError::NotUpgradeAuthority
        );
        drop(data);

        require!(
            args.admin != Pubkey::default()
                && args.delegate != Pubkey::default()
                && args.guardian != Pubkey::default()
                && args.treasury != Pubkey::default(),
            StrategyError::BadConfig
        );
        require!(
            args.tx_cap_lamports <= args.daily_cap_lamports,
            StrategyError::BadConfig
        );
        validate_whitelists(&args.allowed_programs, &args.member_whitelist)?;
        validate_strategies(&args.strategies)?;
        validate_mint_pairs(&args.allowed_mint_pairs)?;
        validate_token_caps(&args.token_caps, &args.strategies)?;

        let state = &mut ctx.accounts.state;
        state.admin = args.admin;
        state.delegate = args.delegate;
        state.guardian = args.guardian;
        state.treasury = args.treasury;
        state.paused = false;
        state.allowed_programs = args.allowed_programs;
        state.member_whitelist = args.member_whitelist;
        state.strategies = args.strategies;
        state.allowed_mint_pairs = args.allowed_mint_pairs;
        state.daily_cap_lamports = args.daily_cap_lamports;
        state.tx_cap_lamports = args.tx_cap_lamports;
        state.token_caps = args.token_caps;
        state.strategy_debt = [0; MAX_STRATEGIES];
        state.pending_total = [0; MAX_STRATEGIES];
        state.spent_sol_hourly = [0; 24];
        state.spent_token_hourly = vec![0; 24 * MAX_TOKEN_CAPS];
        state.spent_swap_hourly = vec![0; 24 * MAX_MINT_PAIRS];
        state.window_start_hour = 0;
        state.pending = None;
        state.proposed_admin = None;
        state.vault_bump = ctx.bumps.vault;
        state.bump = ctx.bumps.state;
        emit!(Initialized {
            admin: args.admin,
            delegate: args.delegate
        });
        Ok(())
    }

    // -- member entry ----------------------------------------------------------

    /// Member deposit: moves `amount` of the strategy's collateral mint
    /// (JUPSOL…) from the member ATA to the vault ATA and records it in the
    /// member's `member_deposit` PDA. `tip_lamports` pays the delegate for
    /// the upcoming strategy transactions in the same atomic transaction —
    /// mandatory (MIN_TIP, no free-riding the keeper) and capped at
    /// MAX_TIP_LAMPORTS so a bad client cannot silently drain the member. Deposit itself is permissionless: the
    /// member only sends funds, there is nothing to steal.
    pub fn deposit(
        ctx: Context<Deposit>,
        strategy_index: u8,
        amount: u64,
        tip_lamports: u64,
    ) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, StrategyError::Paused);
        let strategy = state
            .strategies
            .get(strategy_index as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        // Clamp to the member ATA balance: the swap+deposit flow deposits the
        // quote's expected out amount, so a small slippage shortfall must not
        // revert the whole transaction — pending records what actually moved.
        let amount = amount.min(token_amount(&ctx.accounts.member_ata.to_account_info())?);
        require!(amount > 0, StrategyError::BadConfig);
        require!(tip_lamports >= MIN_TIP_LAMPORTS, StrategyError::TipTooSmall);
        require!(tip_lamports <= MAX_TIP_LAMPORTS, StrategyError::TipTooLarge);
        // The collateral ATA may live under SPL Token or Token-2022 — the
        // account's own program owner selects the derivation.
        let member_ata_program = require_ata_owned(
            &ctx.accounts.member_ata.to_account_info(),
            ctx.accounts.member.key(),
            strategy.collateral_mint,
        )?;
        let vault_ata_program = require_ata_owned(
            &ctx.accounts.vault_ata.to_account_info(),
            ctx.accounts.vault.key(),
            strategy.collateral_mint,
        )?;
        // Same mint => same program: a legacy member ATA and a T22 vault ATA
        // for the same mint would live at different derivations and the
        // transfer could never be reconciled.
        require!(
            vault_ata_program == member_ata_program,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.token_program.key() == member_ata_program,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.delegate.key() == state.delegate,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.share_mint.key() == strategy.share_mint,
            StrategyError::WrongAccount
        );
        // The share mint's program owner IS its token program — covers T22
        // share tokens (FLiP) without any config field.
        let share_token_program = *ctx.accounts.share_mint.owner;
        require!(
            share_token_program == TOKEN_PROGRAM_ID || share_token_program == TOKEN_2022_PROGRAM_ID,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.share_token_program.key() == share_token_program,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.member_share_ata.key()
                == ata_address(
                    ctx.accounts.member.key(),
                    strategy.share_mint,
                    &share_token_program
                ),
            StrategyError::WrongAccount
        );
        // Shares scale by decimal difference: share decimals must be at
        // least collateral decimals, bounded so the multiplier cannot overflow.
        require!(
            ctx.accounts.collateral_mint.key() == strategy.collateral_mint,
            StrategyError::WrongAccount
        );
        mint_extensions_allowed(&ctx.accounts.collateral_mint.to_account_info(), false)?;
        mint_extensions_allowed(&ctx.accounts.share_mint.to_account_info(), true)?;
        let collateral_decimals = mint_decimals(&ctx.accounts.collateral_mint.to_account_info())?;
        let share_decimals = mint_decimals(&ctx.accounts.share_mint.to_account_info())?;
        scaled_share_amount(1, collateral_decimals, share_decimals)?;

        // The member's share ATA must exist by the time the delegate issues
        // shares — create it idempotently here so the member (not the
        // delegate's tip float) pays the rent.
        invoke(
            &create_ata_ix(
                ctx.accounts.member.key(),
                ctx.accounts.member_share_ata.key(),
                ctx.accounts.member.key(),
                strategy.share_mint,
                &share_token_program,
            ),
            &[
                ctx.accounts.member.to_account_info(),
                ctx.accounts.member_share_ata.to_account_info(),
                ctx.accounts.member.to_account_info(),
                ctx.accounts.share_mint.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.share_token_program.to_account_info(),
            ],
        )?;

        // Member is a real signer — a plain invoke (no PDA seeds) moves the
        // collateral into the vault. TransferChecked: Token-2022 mints with
        // a transfer-fee extension reject plain Transfer, and `pending` must
        // record what ACTUALLY arrived — not what was sent — or shares would
        // be issued for value the vault never received.
        let received_before = token_amount(&ctx.accounts.vault_ata.to_account_info())?;
        invoke(
            &spl_transfer_checked_ix(
                &member_ata_program,
                ctx.accounts.member_ata.key(),
                strategy.collateral_mint,
                ctx.accounts.vault_ata.key(),
                ctx.accounts.member.key(),
                amount,
                collateral_decimals,
            ),
            &[
                ctx.accounts.member_ata.to_account_info(),
                ctx.accounts.collateral_mint.to_account_info(),
                ctx.accounts.vault_ata.to_account_info(),
                ctx.accounts.member.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
            ],
        )?;
        let received = token_amount(&ctx.accounts.vault_ata.to_account_info())?
            .saturating_sub(received_before);
        require!(received > 0, StrategyError::BadConfig);
        invoke(
            &system_instruction::transfer(
                &ctx.accounts.member.key(),
                &ctx.accounts.delegate.key(),
                tip_lamports,
            ),
            &[
                ctx.accounts.member.to_account_info(),
                ctx.accounts.delegate.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;

        let deposit = &mut ctx.accounts.member_deposit;
        if deposit.pending > 0 || deposit.issued > 0 {
            require!(
                deposit.collateral_mint == strategy.collateral_mint
                    && deposit.share_mint == strategy.share_mint,
                StrategyError::WrongAccount
            );
        }
        deposit.member = ctx.accounts.member.key();
        deposit.strategy = strategy_index;
        deposit.collateral_mint = strategy.collateral_mint;
        deposit.share_mint = strategy.share_mint;
        deposit.bump = ctx.bumps.member_deposit;
        deposit.pending = deposit.pending.saturating_add(received);
        state.pending_total[strategy_index as usize] =
            state.pending_total[strategy_index as usize].saturating_add(received);
        emit!(Deposited {
            member: deposit.member,
            strategy: strategy_index,
            amount: received,
            pending: deposit.pending
        });
        Ok(())
    }

    // -- delegate-driven protocol ops (post-conditioned) ---------------------

    /// Jupiter Lend `operate` on a configured strategy. The delegate supplies
    /// the instruction data (built off-chain by the SDK/API) and declares the
    /// intended deltas; the program replays the CPI with the vault signing,
    /// then proves the declared operation against the vault's token-account
    /// deltas (exact outflows, tolerated inflows) and the pinned position/NFT
    /// accounts. Fluid's normalized position fields are deliberately not used
    /// as flow witnesses — dust debt is not the tick-encoded debt.
    /// A withdrawal whose collateral lands anywhere but the vault ATA fails.
    /// A delegate that declares zero but moves funds fails. Total debt can
    /// never exceed the configured ceiling, whatever the delegate does.
    pub fn jl_operate(
        ctx: Context<ProtocolOp>,
        strategy_index: u8,
        col_delta: i64,
        debt_delta: i64,
        data: Vec<u8>,
    ) -> Result<()> {
        let state = &mut ctx.accounts.state;
        if state.paused {
            // Paused means deleverage-only: collateral withdrawals and debt
            // repayments remain available, never new leverage.
            require!(
                col_delta <= 0 && debt_delta <= 0 && (col_delta != 0 || debt_delta != 0),
                StrategyError::Paused
            );
        }
        let strategy = state
            .strategies
            .get(strategy_index as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        require!(
            col_delta != i64::MIN && debt_delta != i64::MIN,
            StrategyError::BadConfig
        );

        let vault_key = ctx.accounts.vault.key();
        let col_ata = find_ata(ctx.remaining_accounts, vault_key, strategy.collateral_mint)?;
        let debt_ata = find_ata(ctx.remaining_accounts, vault_key, strategy.borrow_mint)?;
        let nft_ata = find_ata(
            ctx.remaining_accounts,
            vault_key,
            strategy.position_nft_mint,
        )?;
        let position = find_position(ctx.remaining_accounts, &strategy)?;

        // Bind the exact protocol program and validate the instruction shape
        // plus every security-relevant account pin before signing anything.
        let (program_info, data_accounts) = ctx
            .remaining_accounts
            .split_last()
            .ok_or(StrategyError::MissingAccounts)?;
        require!(
            program_info.key() == strategy.vaults_program,
            StrategyError::ProgramNotAllowed
        );
        let account_keys: Vec<Pubkey> = data_accounts.iter().map(|info| info.key()).collect();
        validate_operate_instruction(
            &data,
            &account_keys,
            strategy.vaults_program,
            vault_key,
            col_ata.key(),
            debt_ata.key(),
            position.key(),
            nft_ata.key(),
            col_delta,
            debt_delta,
        )?;

        let col_before = token_amount(&col_ata)?;
        let debt_before = token_amount(&debt_ata)?;
        let others_before = snapshot_undeclared_atas(
            ctx.remaining_accounts,
            vault_key,
            &[col_ata.key(), debt_ata.key(), nft_ata.key()],
        );

        invoke_vault_cpi(
            state,
            ctx.remaining_accounts,
            data,
            vault_key,
            state.vault_bump,
            0,
        )?;

        // Token flows are exact for outflows and lower-bounded (minus a tiny
        // rounding tolerance) for inflows. Zero means exactly zero.
        let col_after = token_amount(&col_ata)?;
        let debt_after = token_amount(&debt_ata)?;
        if col_delta > 0 {
            check_exact_outflow(
                col_before,
                col_after,
                col_delta as u64,
                StrategyError::BadCollateralFlow,
            )?;
        } else if col_delta < 0 {
            check_inflow(
                col_before,
                col_after,
                col_delta.unsigned_abs(),
                StrategyError::BadCollateralFlow,
            )?;
        } else {
            check_zero_delta(col_before, col_after, StrategyError::BadCollateralFlow)?;
        }
        if debt_delta > 0 {
            check_inflow(
                debt_before,
                debt_after,
                debt_delta as u64,
                StrategyError::BadDebtFlow,
            )?;
        } else if debt_delta < 0 {
            check_exact_outflow(
                debt_before,
                debt_after,
                debt_delta.unsigned_abs(),
                StrategyError::BadDebtFlow,
            )?;
        } else {
            check_zero_delta(debt_before, debt_after, StrategyError::BadDebtFlow)?;
        }

        // Principal ceiling: only debt created by this program counts. The
        // measure intentionally excludes pre-existing debt and interest.
        let idx = strategy_index as usize;
        let actual_debt_delta = debt_after as i128 - debt_before as i128;
        if actual_debt_delta > 0 {
            state.strategy_debt[idx] =
                state.strategy_debt[idx].saturating_add(actual_debt_delta as u64);
            require!(
                state.strategy_debt[idx] <= strategy.max_debt,
                StrategyError::DebtCeilingExceeded
            );
        } else {
            state.strategy_debt[idx] =
                state.strategy_debt[idx].saturating_sub((-actual_debt_delta) as u64);
        }

        // The position NFT is still vault property and the ATAs are healthy.
        assert_token_amount(&nft_ata, 1, StrategyError::PositionMoved)?;
        assert_healthy_ata(&col_ata, vault_key)?;
        assert_healthy_ata(&debt_ata, vault_key)?;
        assert_healthy_ata(&nft_ata, vault_key)?;
        assert_undeclared_atas_intact(ctx.remaining_accounts, vault_key, &others_before)?;
        emit!(JlOperate {
            strategy: strategy_index,
            col_delta,
            debt_delta
        });
        Ok(())
    }

    /// Kamino supply/withdraw for the yield leg. The klend program, market,
    /// reserve, owner and destination/source ATA are all pinned before the
    /// vault signs; the stable ATA movement is post-conditioned exactly.
    pub fn kamino_flow(
        ctx: Context<ProtocolOp>,
        strategy_index: u8,
        direction: FlowDirection,
        amount: u64,
        data: Vec<u8>,
    ) -> Result<()> {
        let state = &mut ctx.accounts.state;
        if state.paused {
            require!(direction == FlowDirection::Withdraw, StrategyError::Paused);
        }
        require!(amount > 0, StrategyError::BadConfig);
        require!(amount <= i64::MAX as u64, StrategyError::BadConfig);
        let strategy = state
            .strategies
            .get(strategy_index as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        require!(
            strategy.kamino_program != Pubkey::default(),
            StrategyError::BadConfig
        );
        let stable_mint = strategy.stable_mint;
        let vault_key = ctx.accounts.vault.key();

        let ata = find_ata(ctx.remaining_accounts, vault_key, stable_mint)?;
        let (program_info, data_accounts) = ctx
            .remaining_accounts
            .split_last()
            .ok_or(StrategyError::MissingAccounts)?;
        require!(
            program_info.key() == strategy.kamino_program,
            StrategyError::ProgramNotAllowed
        );
        let account_keys: Vec<Pubkey> = data_accounts.iter().map(|info| info.key()).collect();
        validate_kamino_flow_instruction(
            &data,
            &account_keys,
            direction,
            amount,
            vault_key,
            strategy.kamino_market,
            strategy.kamino_reserve,
            ata.key(),
        )?;
        let before = token_amount(&ata)?;
        let others_before =
            snapshot_undeclared_atas(ctx.remaining_accounts, vault_key, &[ata.key()]);

        invoke_vault_cpi(
            state,
            ctx.remaining_accounts,
            data,
            vault_key,
            state.vault_bump,
            0,
        )?;

        let after = token_amount(&ata)?;
        match direction {
            FlowDirection::Supply => {
                check_exact_outflow(before, after, amount, StrategyError::BadStableFlow)?;
            }
            FlowDirection::Withdraw => {
                check_inflow(before, after, amount, StrategyError::BadStableFlow)?;
            }
        }
        assert_healthy_ata(&ata, vault_key)?;
        assert_undeclared_atas_intact(ctx.remaining_accounts, vault_key, &others_before)?;
        emit!(KaminoFlow {
            strategy: strategy_index,
            direction,
            amount
        });
        Ok(())
    }

    /// Kamino one-time account setup (user metadata, obligation and farm
    /// accounts). These instructions legitimately spend vault rent, so the
    /// lamport drop is bounded and charged against the SOL rolling window.
    pub fn kamino_init(ctx: Context<ProtocolOp>, strategy_index: u8, data: Vec<u8>) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, StrategyError::Paused);
        let strategy = state
            .strategies
            .get(strategy_index as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        require!(
            strategy.kamino_program != Pubkey::default(),
            StrategyError::BadConfig
        );
        let vault_key = ctx.accounts.vault.key();
        let (program_info, data_accounts) = ctx
            .remaining_accounts
            .split_last()
            .ok_or(StrategyError::MissingAccounts)?;
        require!(
            program_info.key() == strategy.kamino_program,
            StrategyError::ProgramNotAllowed
        );
        let account_keys: Vec<Pubkey> = data_accounts.iter().map(|info| info.key()).collect();
        validate_kamino_init_instruction(
            &data,
            &account_keys,
            vault_key,
            strategy.kamino_market,
            strategy.kamino_reserve,
        )?;
        let others_before = snapshot_undeclared_atas(ctx.remaining_accounts, vault_key, &[]);
        let dropped = invoke_vault_cpi(
            state,
            ctx.remaining_accounts,
            data,
            vault_key,
            state.vault_bump,
            KAMINO_INIT_MAX_LAMPORTS,
        )?;
        let daily_cap_lamports = state.daily_cap_lamports;
        spend_window(
            state,
            dropped,
            KAMINO_INIT_MAX_LAMPORTS,
            daily_cap_lamports,
            WindowKind::Sol,
        )?;
        assert_undeclared_atas_intact(ctx.remaining_accounts, vault_key, &others_before)?;
        Ok(())
    }

    /// Swap between two whitelisted mints (Jupiter aggregator or any allowed
    /// venue). Input must leave the vault ATA by exactly `amount`; output must
    /// land in the vault ATA by at least `min_out` — routing the output
    /// anywhere else simply fails the post-condition.
    pub fn swap(
        ctx: Context<ProtocolOp>,
        in_mint: Pubkey,
        out_mint: Pubkey,
        amount: u64,
        min_out: u64,
        data: Vec<u8>,
    ) -> Result<()> {
        let state = &mut ctx.accounts.state;
        let paused = state.paused;
        require!(
            state
                .allowed_mint_pairs
                .iter()
                .any(|p| p.from == in_mint && p.to == out_mint),
            StrategyError::MintPairNotAllowed
        );
        require!(amount > 0 && min_out > 0, StrategyError::BadConfig);
        // `amount as i64` wraps above i64::MAX — reject before the delta math.
        require!(amount <= i64::MAX as u64, StrategyError::BadConfig);
        // For pairs flagged near-equivalent (USDT↔USDG) the delegate cannot
        // set a floor below `amount * (1 - max_deviation_bps)` — a compromised
        // key could otherwise drain value via deliberately bad fills.
        let pair_index = state
            .allowed_mint_pairs
            .iter()
            .position(|p| p.from == in_mint && p.to == out_mint)
            .unwrap();
        let pair = &state.allowed_mint_pairs[pair_index];
        if paused {
            // Paused swaps are exclusively deleverage-style, near-equivalent
            // pairs; unbounded pairs stay frozen because their loss is not
            // locally bounded without an oracle.
            require!(pair.max_deviation_bps > 0, StrategyError::Paused);
        }
        if pair.max_deviation_bps > 0 {
            let floor = decimal_scaled_floor(
                amount,
                pair.from_decimals,
                pair.to_decimals,
                pair.max_deviation_bps,
            )?;
            require!(min_out as u128 >= floor, StrategyError::MinOutTooLow);
        }
        // Per-pair rolling cap: a compromised delegate can burn at most
        // daily_cap input units a day through bad fills before the guardian
        // pauses — bounded loss without any oracle dependency.
        let daily_cap = pair.daily_cap;
        let vault_key = ctx.accounts.vault.key();
        let in_ata = find_ata(ctx.remaining_accounts, vault_key, in_mint)?;
        let out_ata = find_ata(ctx.remaining_accounts, vault_key, out_mint)?;
        let in_before = token_amount(&in_ata)?;
        let out_before = token_amount(&out_ata)?;
        let others_before = snapshot_undeclared_atas(
            ctx.remaining_accounts,
            vault_key,
            &[in_ata.key(), out_ata.key()],
        );

        let swap_program = ctx
            .remaining_accounts
            .last()
            .ok_or(StrategyError::MissingAccounts)?
            .key();
        for strategy in &state.strategies {
            require!(
                swap_program != strategy.vaults_program,
                StrategyError::ProgramNotAllowed
            );
            require!(
                swap_program != strategy.kamino_program,
                StrategyError::ProgramNotAllowed
            );
        }
        spend_window(
            state,
            amount,
            daily_cap,
            daily_cap,
            WindowKind::Swap(pair_index),
        )?;
        invoke_vault_cpi(
            state,
            ctx.remaining_accounts,
            data,
            vault_key,
            state.vault_bump,
            0,
        )?;

        // Input must leave by exactly `amount` — a swap whose output goes to
        // an external account leaves the vault ATA short and fails; a swap
        // that pulls more than declared fails too.
        assert_delta_exact(
            &in_ata,
            in_before,
            -(amount as i64),
            StrategyError::BadSwapFlow,
        )?;
        assert_delta(
            &out_ata,
            out_before,
            min_out as i64,
            StrategyError::BadSwapOut,
        )?;
        assert_healthy_ata(&in_ata, vault_key)?;
        assert_healthy_ata(&out_ata, vault_key)?;
        assert_undeclared_atas_intact(ctx.remaining_accounts, vault_key, &others_before)?;
        emit!(Swap {
            in_mint,
            out_mint,
            amount,
            min_out
        });
        Ok(())
    }

    // -- exits ----------------------------------------------------------------

    /// SOL transfer to a whitelisted member, capped per transaction and over
    /// a rolling 24-hour window (hourly buckets — no midnight double-spend).
    pub fn payout(ctx: Context<Payout>, amount: u64) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, StrategyError::Paused);
        require!(
            state
                .member_whitelist
                .contains(&ctx.accounts.destination.key()),
            StrategyError::NotWhitelisted
        );
        spend_allowance(state, amount)?;

        let seeds: &[&[u8]] = &[b"vault", &[state.vault_bump]];
        invoke_signed(
            &system_instruction::transfer(
                &ctx.accounts.vault.key(),
                &ctx.accounts.destination.key(),
                amount,
            ),
            &[
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.destination.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
            &[seeds],
        )?;
        emit!(PayoutSent {
            destination: ctx.accounts.destination.key(),
            amount
        });
        Ok(())
    }

    /// SPL payout: destination must be the ATA of a whitelisted member for
    /// that mint, capped by the same rolling window (token base units).
    pub fn payout_token(ctx: Context<PayoutToken>, mint: Pubkey, amount: u64) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, StrategyError::Paused);
        let vault_key = ctx.accounts.vault.key();
        let token_program =
            require_ata_owned(&ctx.accounts.source.to_account_info(), vault_key, mint)?;
        require!(
            ctx.accounts.token_program.key() == token_program,
            StrategyError::WrongAccount
        );
        require!(
            is_member_ata(state, &ctx.accounts.destination.key(), mint),
            StrategyError::NotWhitelisted
        );
        spend_token_allowance(state, mint, amount)?;
        require!(
            ctx.accounts.mint_info.key() == mint,
            StrategyError::WrongAccount
        );
        let decimals = mint_decimals(&ctx.accounts.mint_info.to_account_info())?;

        let seeds: &[&[u8]] = &[b"vault", &[state.vault_bump]];
        invoke_signed(
            &spl_transfer_checked_ix(
                &token_program,
                ctx.accounts.source.key(),
                mint,
                ctx.accounts.destination.key(),
                vault_key,
                amount,
                decimals,
            ),
            &[
                ctx.accounts.source.to_account_info(),
                ctx.accounts.mint_info.to_account_info(),
                ctx.accounts.destination.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
            ],
            &[seeds],
        )?;
        emit!(TokenPayoutSent {
            destination: ctx.accounts.destination.key(),
            mint,
            amount
        });
        Ok(())
    }

    /// Issue share tokens (FSOL/FLiP) to a depositor against the collateral
    /// units recorded in `member_deposit.pending`, scaled by the mint decimal
    /// difference — this is the guarantee that deposited collateral value is
    /// paid out in shares no matter
    /// what the delegate does between the two transactions. The destination
    /// is derived from the deposit record itself, so the whitelist and the
    /// rolling payout caps do not apply: a depositor can only ever receive
    /// their own shares, and never more than they deposited.
    pub fn issue_shares(ctx: Context<IssueShares>, amount: u64) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, StrategyError::Paused);
        let deposit = &mut ctx.accounts.member_deposit;
        let strategy = state
            .strategies
            .get(deposit.strategy as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        require!(
            strategy.collateral_mint == deposit.collateral_mint
                && strategy.share_mint == deposit.share_mint,
            StrategyError::WrongAccount
        );
        require!(amount > 0, StrategyError::BadConfig);
        require!(
            amount <= deposit.pending,
            StrategyError::InsufficientDeposit
        );
        let vault_key = ctx.accounts.vault.key();
        let token_program = require_ata_owned(
            &ctx.accounts.source.to_account_info(),
            vault_key,
            strategy.share_mint,
        )?;
        require!(
            ctx.accounts.token_program.key() == token_program,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.destination.key()
                == ata_address(deposit.member, strategy.share_mint, &token_program),
            StrategyError::WrongAccount
        );
        assert_healthy_ata(&ctx.accounts.source.to_account_info(), vault_key)?;
        require!(
            ctx.accounts.share_mint.key() == strategy.share_mint,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.collateral_mint.key() == strategy.collateral_mint,
            StrategyError::WrongAccount
        );
        let share_decimals = mint_decimals(&ctx.accounts.share_mint.to_account_info())?;
        let collateral_decimals = mint_decimals(&ctx.accounts.collateral_mint.to_account_info())?;
        let share_amount = scaled_share_amount(amount, collateral_decimals, share_decimals)?;

        deposit.pending -= amount;
        deposit.issued = deposit.issued.saturating_add(amount);
        state.pending_total[deposit.strategy as usize] =
            state.pending_total[deposit.strategy as usize].saturating_sub(amount);
        let seeds: &[&[u8]] = &[b"vault", &[state.vault_bump]];
        invoke_signed(
            &spl_transfer_checked_ix(
                &token_program,
                ctx.accounts.source.key(),
                strategy.share_mint,
                ctx.accounts.destination.key(),
                vault_key,
                share_amount,
                share_decimals,
            ),
            &[
                ctx.accounts.source.to_account_info(),
                ctx.accounts.share_mint.to_account_info(),
                ctx.accounts.destination.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
            ],
            &[seeds],
        )?;
        emit!(SharesIssued {
            member: deposit.member,
            mint: strategy.share_mint,
            amount,
            remaining: deposit.pending,
        });
        Ok(())
    }

    /// Cancel unissued collateral and refund it to the member. This is a
    /// member-exit path and deliberately remains available while paused.
    pub fn cancel_deposit(ctx: Context<CancelDeposit>, strategy_index: u8) -> Result<()> {
        let state = &mut ctx.accounts.state;
        let deposit = &mut ctx.accounts.member_deposit;
        require!(
            deposit.strategy == strategy_index,
            StrategyError::UnknownStrategy
        );
        require!(deposit.pending > 0, StrategyError::InsufficientDeposit);
        let strategy = state
            .strategies
            .get(strategy_index as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        require!(
            strategy.collateral_mint == deposit.collateral_mint
                && strategy.share_mint == deposit.share_mint,
            StrategyError::WrongAccount
        );
        let vault_key = ctx.accounts.vault.key();
        let token_program = require_ata_owned(
            &ctx.accounts.vault_ata.to_account_info(),
            vault_key,
            strategy.collateral_mint,
        )?;
        require!(
            ctx.accounts.token_program.key() == token_program,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.member_ata.key()
                == ata_address(
                    ctx.accounts.member.key(),
                    strategy.collateral_mint,
                    &token_program
                ),
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.collateral_mint.key() == strategy.collateral_mint,
            StrategyError::WrongAccount
        );
        let decimals = mint_decimals(&ctx.accounts.collateral_mint.to_account_info())?;
        let amount = deposit.pending;
        state.pending_total[strategy_index as usize] =
            state.pending_total[strategy_index as usize].saturating_sub(amount);
        deposit.pending = 0;
        let seeds: &[&[u8]] = &[b"vault", &[state.vault_bump]];
        invoke_signed(
            &spl_transfer_checked_ix(
                &token_program,
                ctx.accounts.vault_ata.key(),
                strategy.collateral_mint,
                ctx.accounts.member_ata.key(),
                vault_key,
                amount,
                decimals,
            ),
            &[
                ctx.accounts.vault_ata.to_account_info(),
                ctx.accounts.collateral_mint.to_account_info(),
                ctx.accounts.member_ata.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
            ],
            &[seeds],
        )?;
        emit!(DepositCanceled {
            member: deposit.member,
            strategy: strategy_index,
            amount,
        });
        Ok(())
    }

    /// Redeem issued shares for collateral, in collateral units. Shares first
    /// return to the vault with an exact-delta post-condition, then collateral
    /// is paid to the member's canonical ATA. Member exits are not capped by
    /// delegate payout windows and remain available while paused.
    pub fn redeem_shares(
        ctx: Context<RedeemShares>,
        strategy_index: u8,
        amount: u64,
    ) -> Result<()> {
        let state = &ctx.accounts.state;
        let deposit = &mut ctx.accounts.member_deposit;
        require!(
            deposit.strategy == strategy_index,
            StrategyError::UnknownStrategy
        );
        require!(amount > 0, StrategyError::BadConfig);
        require!(amount <= deposit.issued, StrategyError::InsufficientDeposit);
        let strategy = state
            .strategies
            .get(strategy_index as usize)
            .ok_or(StrategyError::UnknownStrategy)?
            .clone();
        require!(
            strategy.collateral_mint == deposit.collateral_mint
                && strategy.share_mint == deposit.share_mint,
            StrategyError::WrongAccount
        );
        let vault_key = ctx.accounts.vault.key();
        let collateral_program = require_ata_owned(
            &ctx.accounts.vault_collateral_ata.to_account_info(),
            vault_key,
            strategy.collateral_mint,
        )?;
        require!(
            ctx.accounts.collateral_token_program.key() == collateral_program,
            StrategyError::WrongAccount
        );
        let share_program = require_ata_owned(
            &ctx.accounts.vault_share_ata.to_account_info(),
            vault_key,
            strategy.share_mint,
        )?;
        require!(
            ctx.accounts.share_token_program.key() == share_program,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.member_collateral_ata.key()
                == ata_address(
                    ctx.accounts.member.key(),
                    strategy.collateral_mint,
                    &collateral_program
                ),
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.member_share_ata.key()
                == ata_address(
                    ctx.accounts.member.key(),
                    strategy.share_mint,
                    &share_program
                ),
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.collateral_mint.key() == strategy.collateral_mint
                && ctx.accounts.share_mint.key() == strategy.share_mint,
            StrategyError::WrongAccount
        );
        // Idle collateral excludes every unissued deposit. A withdrawal that
        // would eat the pending reserve fails before any token moves.
        let idle = token_amount(&ctx.accounts.vault_collateral_ata.to_account_info())?
            .saturating_sub(state.pending_total[strategy_index as usize]);
        require!(idle >= amount, StrategyError::InsufficientDeposit);

        let collateral_decimals = mint_decimals(&ctx.accounts.collateral_mint.to_account_info())?;
        let share_decimals = mint_decimals(&ctx.accounts.share_mint.to_account_info())?;
        let share_amount = scaled_share_amount(amount, collateral_decimals, share_decimals)?;

        let vault_share_before = token_amount(&ctx.accounts.vault_share_ata.to_account_info())?;
        invoke(
            &spl_transfer_checked_ix(
                &share_program,
                ctx.accounts.member_share_ata.key(),
                strategy.share_mint,
                ctx.accounts.vault_share_ata.key(),
                ctx.accounts.member.key(),
                share_amount,
                share_decimals,
            ),
            &[
                ctx.accounts.member_share_ata.to_account_info(),
                ctx.accounts.share_mint.to_account_info(),
                ctx.accounts.vault_share_ata.to_account_info(),
                ctx.accounts.member.to_account_info(),
                ctx.accounts.share_token_program.to_account_info(),
            ],
        )?;
        let vault_share_after = token_amount(&ctx.accounts.vault_share_ata.to_account_info())?;
        require!(
            vault_share_after.saturating_sub(vault_share_before) == share_amount
                && vault_share_after >= vault_share_before,
            StrategyError::BadSwapFlow
        );

        deposit.issued = deposit.issued.saturating_sub(amount);
        let seeds: &[&[u8]] = &[b"vault", &[state.vault_bump]];
        invoke_signed(
            &spl_transfer_checked_ix(
                &collateral_program,
                ctx.accounts.vault_collateral_ata.key(),
                strategy.collateral_mint,
                ctx.accounts.member_collateral_ata.key(),
                vault_key,
                amount,
                collateral_decimals,
            ),
            &[
                ctx.accounts.vault_collateral_ata.to_account_info(),
                ctx.accounts.collateral_mint.to_account_info(),
                ctx.accounts.member_collateral_ata.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.collateral_token_program.to_account_info(),
            ],
            &[seeds],
        )?;
        emit!(SharesRedeemed {
            member: deposit.member,
            strategy: strategy_index,
            amount,
            remaining: deposit.issued,
        });
        Ok(())
    }

    /// Move yield to the treasury — the only delegate-callable exit besides
    /// capped member payouts. Destination is fixed in state, timelocked to
    /// change. Strategy-critical mints are never sweepable and the amount
    /// burns the same rolling token cap as member payouts: a compromised
    /// delegate can bleed the vault to the treasury (DoS / insolvency),
    /// so the flow is bounded too.
    pub fn sweep(ctx: Context<Sweep>, mint: Pubkey, amount: u64) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, StrategyError::Paused);
        require!(amount > 0, StrategyError::BadConfig);
        for strategy in &state.strategies {
            require!(
                mint != strategy.collateral_mint
                    && mint != strategy.share_mint
                    && mint != strategy.borrow_mint
                    && mint != strategy.stable_mint
                    && mint != strategy.position_nft_mint,
                StrategyError::StrategyAssetNotSweepable
            );
        }
        spend_token_allowance(state, mint, amount)?;
        let vault_key = ctx.accounts.vault.key();
        let treasury = state.treasury;
        let token_program =
            require_ata_owned(&ctx.accounts.source.to_account_info(), vault_key, mint)?;
        require!(
            ctx.accounts.token_program.key() == token_program,
            StrategyError::WrongAccount
        );
        let expected_dest = ata_address(treasury, mint, &token_program);
        require!(
            ctx.accounts.destination.key() == expected_dest,
            StrategyError::WrongAccount
        );
        require!(
            ctx.accounts.mint_info.key() == mint,
            StrategyError::WrongAccount
        );
        let decimals = mint_decimals(&ctx.accounts.mint_info.to_account_info())?;

        let seeds: &[&[u8]] = &[b"vault", &[state.vault_bump]];
        invoke_signed(
            &spl_transfer_checked_ix(
                &token_program,
                ctx.accounts.source.key(),
                mint,
                ctx.accounts.destination.key(),
                vault_key,
                amount,
                decimals,
            ),
            &[
                ctx.accounts.source.to_account_info(),
                ctx.accounts.mint_info.to_account_info(),
                ctx.accounts.destination.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
            ],
            &[seeds],
        )?;
        emit!(Swept { mint, amount });
        Ok(())
    }

    // -- guardian -----------------------------------------------------------

    /// Fast stop: the guardian can pause but never unpause — it exists to
    /// react to incidents, not to govern.
    pub fn guardian_pause(ctx: Context<GuardianOnly>) -> Result<()> {
        ctx.accounts.state.paused = true;
        emit!(Paused {});
        Ok(())
    }

    /// Guardian veto: cancel a scheduled config change inside its timelock
    /// window — the fast response to a compromised admin queuing a hostile
    /// whitelist, treasury, or delegate change. Scheduling a fresh change
    /// still needs the admin key, so the veto cannot be abused to create
    /// one either.
    pub fn guardian_cancel_pending(ctx: Context<GuardianOnly>) -> Result<()> {
        ctx.accounts.state.pending = None;
        emit!(PendingCanceled {});
        Ok(())
    }

    // -- admin ----------------------------------------------------------------

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.state.paused = paused;
        if paused {
            emit!(Paused {});
        } else {
            emit!(Unpaused {});
        }
        Ok(())
    }

    /// Delegate rotation goes through the 48h timelock like every dangerous
    /// change: an instant swap would let a compromised admin hand the vault
    /// to their own key without a reaction window. For a compromised delegate
    /// the incident path is guardian_pause first, then the scheduled rotation
    /// applies while the vault is frozen.
    /// All dangerous configuration changes go through a 48h timelock so
    /// members have time to exit before new rules apply.
    pub fn schedule_config(ctx: Context<AdminOnly>, change: ConfigChange) -> Result<()> {
        match &change {
            ConfigChange::AllowedPrograms { programs } => validate_whitelists(programs, &[])?,
            ConfigChange::MemberWhitelist { members } => validate_whitelists(&[], members)?,
            ConfigChange::Strategies { strategies } => validate_strategies(strategies)?,
            ConfigChange::MintPairs { pairs } => validate_mint_pairs(pairs)?,
            ConfigChange::Caps {
                daily_lamports,
                tx_lamports,
            } => {
                require!(tx_lamports <= daily_lamports, StrategyError::BadConfig);
            }
            ConfigChange::TokenCaps { caps } => {
                validate_token_caps(caps, &ctx.accounts.state.strategies)?
            }
            ConfigChange::Guardian { guardian } => {
                require!(*guardian != Pubkey::default(), StrategyError::BadConfig);
            }
            ConfigChange::Treasury { treasury } => {
                require!(*treasury != Pubkey::default(), StrategyError::BadConfig);
            }
            ConfigChange::Delegate { delegate } => {
                require!(*delegate != Pubkey::default(), StrategyError::BadConfig);
            }
            ConfigChange::Admin { admin } => {
                require!(*admin != Pubkey::default(), StrategyError::BadConfig);
            }
        }
        let state = &mut ctx.accounts.state;
        // One pending change at a time: silently overwriting a scheduled
        // change hides it from monitors watching eta/event pairs (L-5).
        // The admin retracts their own pending via admin_cancel_pending.
        require!(state.pending.is_none(), StrategyError::PendingExists);
        let eta = Clock::get()?
            .unix_timestamp
            .saturating_add(ADMIN_TIMELOCK_SECS);
        state.pending = Some(PendingConfig {
            eta,
            change: change.clone(),
        });
        // The change itself is emitted for off-chain monitors — the guardian
        // watches this event to veto hostile changes inside the window.
        emit!(ConfigScheduled { eta, change });
        Ok(())
    }

    pub fn apply_config(ctx: Context<AdminOnly>) -> Result<()> {
        let state = &mut ctx.accounts.state;
        let pending = state.pending.take().ok_or(StrategyError::NothingPending)?;
        let now = Clock::get()?.unix_timestamp;
        require!(now >= pending.eta, StrategyError::TimelockNotReady);
        // A stale timelocked change can never apply. Because returning Err
        // reverts any state mutation, the pending entry remains visible until
        // the admin explicitly retracts it (or the guardian vetoes it).
        require!(
            now <= pending.eta.saturating_add(PENDING_EXPIRY_SECS),
            StrategyError::PendingExpired
        );
        match pending.change {
            ConfigChange::AllowedPrograms { programs } => state.allowed_programs = programs,
            ConfigChange::MemberWhitelist { members } => state.member_whitelist = members,
            ConfigChange::Treasury { treasury } => state.treasury = treasury,
            ConfigChange::Delegate { delegate } => {
                state.delegate = delegate;
                emit!(DelegateChanged { delegate });
            }
            ConfigChange::Caps {
                daily_lamports,
                tx_lamports,
            } => {
                state.daily_cap_lamports = daily_lamports;
                state.tx_cap_lamports = tx_lamports;
            }
            ConfigChange::TokenCaps { caps } => {
                validate_token_caps(&caps, &state.strategies)?;
                state.token_caps = caps;
                state.spent_token_hourly = vec![0; 24 * MAX_TOKEN_CAPS];
            }
            ConfigChange::Guardian { guardian } => state.guardian = guardian,
            ConfigChange::Strategies { strategies } => {
                validate_token_caps(&state.token_caps, &strategies)?;
                for (index, strategy) in strategies.iter().enumerate() {
                    require!(
                        state.allowed_programs.contains(&strategy.vaults_program),
                        StrategyError::ProgramNotAllowed
                    );
                    if index < MAX_STRATEGIES
                        && state
                            .strategies
                            .get(index)
                            .is_some_and(|old| old.position_nft_mint != strategy.position_nft_mint)
                    {
                        state.strategy_debt[index] = 0;
                    }
                }
                state.strategies = strategies;
            }
            ConfigChange::MintPairs { pairs } => state.allowed_mint_pairs = pairs,
            // The handover is only PROPOSED here — the new admin must still
            // sign accept_admin. Routing through the 48h timelock (M-5)
            // closes the instant-takeover path a compromised admin key had.
            ConfigChange::Admin { admin } => {
                state.proposed_admin = Some(admin);
                emit!(AdminProposed { new_admin: admin });
            }
        }
        emit!(ConfigApplied {});
        Ok(())
    }

    /// Retract a self-scheduled change — the admin's own escape from
    /// `pending.is_none()` without needing the guardian's veto.
    pub fn admin_cancel_pending(ctx: Context<AdminOnly>) -> Result<()> {
        ctx.accounts.state.pending = None;
        ctx.accounts.state.proposed_admin = None;
        emit!(PendingCanceled {});
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let state = &mut ctx.accounts.state;
        let proposed = state.proposed_admin.ok_or(StrategyError::NothingPending)?;
        require!(
            proposed == ctx.accounts.caller.key(),
            StrategyError::NotProposedAdmin
        );
        state.admin = proposed;
        state.proposed_admin = None;
        emit!(AdminAccepted { admin: proposed });
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// pure instruction validation helpers — unit-tested without the runtime
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
struct OperateArgs {
    new_col: i128,
    new_debt: i128,
    transfer_type: Option<u8>,
}

fn parse_operate_data(data: &[u8]) -> Result<OperateArgs> {
    require!(data.len() >= 42, StrategyError::BadConfig);
    require!(data[0..8] == OPERATE_DISC, StrategyError::BadConfig);
    let new_col = i128::from_le_bytes(data[8..24].try_into().unwrap());
    let new_debt = i128::from_le_bytes(data[24..40].try_into().unwrap());
    let transfer_type = match data[40] {
        0 => None,
        1 => {
            require!(data.len() >= 42, StrategyError::BadConfig);
            Some(data[41])
        }
        _ => return Err(StrategyError::BadConfig.into()),
    };
    Ok(OperateArgs {
        new_col,
        new_debt,
        transfer_type,
    })
}

/// Validate the declared Fluid operate instruction and its account pins.
/// `accounts` are the CPI data accounts only (the callee program is the last
/// remaining account and is not part of this slice). Fluid encodes optional
/// accounts as the vaults program id itself, denoted `none` here.
#[allow(clippy::too_many_arguments)]
fn validate_operate_instruction(
    data: &[u8],
    accounts: &[Pubkey],
    vaults_program: Pubkey,
    vault: Pubkey,
    col_ata: Pubkey,
    debt_ata: Pubkey,
    position: Pubkey,
    nft_ata: Pubkey,
    col_delta: i64,
    debt_delta: i64,
) -> Result<()> {
    let args = parse_operate_data(data)?;
    require!(
        args.new_col == col_delta as i128,
        StrategyError::BadCollateralFlow
    );
    require!(
        args.new_debt == debt_delta as i128,
        StrategyError::BadDebtFlow
    );
    require!(
        args.new_col != i128::MIN && args.new_debt != i128::MIN,
        StrategyError::BadConfig
    );
    require!(
        matches!(args.transfer_type, None | Some(0) | Some(1)),
        StrategyError::BadConfig
    );
    require!(accounts.len() >= 35, StrategyError::MissingAccounts);
    let none = vaults_program;
    let pin = |index: usize, expected: Pubkey| -> Result<()> {
        require!(accounts[index] == expected, StrategyError::WrongAccount);
        Ok(())
    };
    let pin_opt = |index: usize, expected: Pubkey| -> Result<()> {
        require!(
            accounts[index] == expected || accounts[index] == none,
            StrategyError::WrongAccount
        );
        Ok(())
    };
    pin(0, vault)?;
    pin_opt(1, col_ata)?;
    pin_opt(2, debt_ata)?;
    pin_opt(3, vault)?;
    pin_opt(4, debt_ata)?;
    pin_opt(5, col_ata)?;
    pin(11, position)?;
    pin(12, nft_ata)?;
    pin(26, none)?;
    pin(27, none)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn validate_kamino_flow_instruction(
    data: &[u8],
    accounts: &[Pubkey],
    direction: FlowDirection,
    amount: u64,
    vault: Pubkey,
    market: Pubkey,
    reserve: Pubkey,
    stable_ata: Pubkey,
) -> Result<()> {
    require!(data.len() >= 16, StrategyError::BadConfig);
    require!(accounts.len() >= 10, StrategyError::MissingAccounts);
    match direction {
        FlowDirection::Supply => {
            require!(data[0..8] == KLEND_DEPOSIT_DISC, StrategyError::BadConfig);
            let liquidity_amount = u64::from_le_bytes(data[8..16].try_into().unwrap());
            require!(liquidity_amount == amount, StrategyError::BadStableFlow);
        }
        FlowDirection::Withdraw => {
            require!(data[0..8] == KLEND_WITHDRAW_DISC, StrategyError::BadConfig);
        }
    }
    require!(accounts[0] == vault, StrategyError::WrongAccount);
    require!(accounts[2] == market, StrategyError::WrongAccount);
    require!(accounts[4] == reserve, StrategyError::WrongAccount);
    require!(accounts[9] == stable_ata, StrategyError::WrongAccount);
    Ok(())
}

fn validate_kamino_init_instruction(
    data: &[u8],
    accounts: &[Pubkey],
    vault: Pubkey,
    market: Pubkey,
    reserve: Pubkey,
) -> Result<()> {
    require!(data.len() >= 8, StrategyError::BadConfig);
    let disc: [u8; 8] = data[0..8].try_into().unwrap();
    if disc == KLEND_INIT_USER_METADATA_DISC {
        require!(accounts.len() >= 6, StrategyError::MissingAccounts);
        require!(
            accounts[0] == vault && accounts[1] == vault,
            StrategyError::WrongAccount
        );
    } else if disc == KLEND_INIT_OBLIGATION_DISC {
        require!(accounts.len() >= 9, StrategyError::MissingAccounts);
        require!(
            accounts[0] == vault && accounts[1] == vault && accounts[3] == market,
            StrategyError::WrongAccount
        );
    } else if disc == KLEND_INIT_FARMS_DISC {
        require!(accounts.len() >= 11, StrategyError::MissingAccounts);
        require!(
            accounts[0] == vault
                && accounts[1] == vault
                && accounts[4] == reserve
                && accounts[7] == market,
            StrategyError::WrongAccount
        );
    } else {
        return Err(StrategyError::BadConfig.into());
    }
    Ok(())
}

/// Exact vault outflow helper: a declared outflow is never approximate.
fn check_exact_outflow(before: u64, after: u64, amount: u64, err: StrategyError) -> Result<()> {
    if before.saturating_sub(after) != amount || after > before {
        return Err(err.into());
    }
    Ok(())
}

/// Inflows into pinned vault ATAs may lose at most INFLOW_TOL base units to
/// protocol rounding and must never be negative.
fn check_inflow(before: u64, after: u64, declared: u64, err: StrategyError) -> Result<()> {
    if after < before {
        return Err(err.into());
    }
    let gained = after - before;
    if gained.saturating_add(INFLOW_TOL) < declared {
        return Err(err.into());
    }
    Ok(())
}

fn check_zero_delta(before: u64, after: u64, err: StrategyError) -> Result<()> {
    if after != before {
        return Err(err.into());
    }
    Ok(())
}

/// Share units corresponding to collateral units under the decimal-scaled
/// issuance rule. Share decimals must dominate collateral decimals, with the
/// difference capped at 9 so the multiplier and u64 conversion cannot overflow.
fn scaled_share_amount(amount: u64, collateral_decimals: u8, share_decimals: u8) -> Result<u64> {
    require!(
        share_decimals >= collateral_decimals,
        StrategyError::BadConfig
    );
    let diff = share_decimals - collateral_decimals;
    require!(diff <= 9, StrategyError::BadConfig);
    amount
        .checked_mul(10u64.pow(diff as u32))
        .ok_or(StrategyError::BadConfig.into())
}

/// Decimal-scaled near-equivalence floor:
/// amount × 10^to_dec / 10^from_dec × (10000-dev)/10000, all in u128.
fn decimal_scaled_floor(
    amount: u64,
    from_decimals: u8,
    to_decimals: u8,
    deviation_bps: u16,
) -> Result<u128> {
    require!(deviation_bps <= 10_000, StrategyError::BadConfig);
    let scaled = (amount as u128)
        .checked_mul(10u128.pow(to_decimals as u32))
        .ok_or(StrategyError::BadConfig)?
        .checked_div(10u128.pow(from_decimals as u32))
        .ok_or(StrategyError::BadConfig)?;
    Ok(scaled
        .checked_mul((10_000 - deviation_bps) as u128)
        .ok_or(StrategyError::BadConfig)?
        / 10_000)
}

/// Token-2022 mint TLV extension scanner. Base mint: 82 bytes, zero padding
/// through 164, account-type byte at 165, then u16 type + u16 length entries.
/// Returns true when a forbidden extension is present. `reject_transfer_fee`
/// is enabled only for share mints: redeem requires exact share delivery.
fn mint_has_forbidden_extensions(data: &[u8], reject_transfer_fee: bool) -> bool {
    const TRANSFER_FEE_CONFIG: u16 = 1;
    const DEFAULT_ACCOUNT_STATE: u16 = 6;
    const NON_TRANSFERABLE: u16 = 9;
    const PERMANENT_DELEGATE: u16 = 12;
    const TRANSFER_HOOK: u16 = 14;
    if data.len() <= 166 {
        return false;
    }
    let mut off = 166usize;
    while off + 4 <= data.len() {
        let kind = u16::from_le_bytes([data[off], data[off + 1]]);
        let len = u16::from_le_bytes([data[off + 2], data[off + 3]]) as usize;
        off += 4;
        if off + len > data.len() {
            return true; // malformed extension data is not acceptable collateral/share
        }
        let body = &data[off..off + len];
        if matches!(
            kind,
            DEFAULT_ACCOUNT_STATE | NON_TRANSFERABLE | PERMANENT_DELEGATE
        ) {
            return true;
        }
        if kind == TRANSFER_FEE_CONFIG && reject_transfer_fee {
            return true;
        }
        if kind == TRANSFER_HOOK {
            // TransferHook layout: authority pubkey then program id pubkey.
            // A zero program id means no hook; any non-zero id is forbidden.
            if len >= 64 && body[32..64].iter().any(|b| *b != 0) {
                return true;
            }
        }
        off += len;
    }
    false
}

fn mint_extensions_allowed(mint: &AccountInfo, reject_transfer_fee: bool) -> Result<()> {
    require!(
        mint.owner == &TOKEN_PROGRAM_ID || mint.owner == &TOKEN_2022_PROGRAM_ID,
        StrategyError::WrongAccount
    );
    if mint.owner == &TOKEN_2022_PROGRAM_ID {
        let data = mint.try_borrow_data()?;
        require!(
            !mint_has_forbidden_extensions(&data, reject_transfer_fee),
            StrategyError::BadConfig
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/// Per-mint payout-cap sanity: bounded size, no duplicate/default mint, and
/// never a strategy position NFT or share mint — those assets must remain
/// impossible to pay out no matter which exit path is used.
fn validate_token_caps(caps: &[TokenCap], strategies: &[StrategyConfig]) -> Result<()> {
    require!(caps.len() <= MAX_TOKEN_CAPS, StrategyError::BadConfig);
    for (i, cap) in caps.iter().enumerate() {
        require!(cap.mint != Pubkey::default(), StrategyError::BadConfig);
        require!(
            !caps[..i].iter().any(|q| q.mint == cap.mint),
            StrategyError::BadConfig
        );
        for strategy in strategies {
            require!(
                cap.mint != strategy.position_nft_mint && cap.mint != strategy.share_mint,
                StrategyError::BadConfig
            );
        }
    }
    Ok(())
}

/// Mint-pair sanity: bounded size, no self-pair, deviation ≤ 100% (bps is
/// u16 — an over-10_000 value would underflow the floor math), and no
/// duplicate from→to (dups would stack the per-pair daily caps).
fn validate_mint_pairs(pairs: &[MintPair]) -> Result<()> {
    require!(pairs.len() <= MAX_MINT_PAIRS, StrategyError::BadConfig);
    for (i, p) in pairs.iter().enumerate() {
        require!(p.from != p.to, StrategyError::BadConfig);
        require!(p.max_deviation_bps <= 10_000, StrategyError::BadConfig);
        require!(
            !pairs[..i].iter().any(|q| q.from == p.from && q.to == p.to),
            StrategyError::BadConfig
        );
    }
    Ok(())
}

/// Strategy-config sanity: bounded size and every pubkey set. The
/// vaults_program whitelist check happens at apply time so programs can be
/// scheduled together with the strategy that uses them.
fn validate_strategies(strategies: &[StrategyConfig]) -> Result<()> {
    require!(strategies.len() <= MAX_STRATEGIES, StrategyError::BadConfig);
    for s in strategies {
        require!(
            s.vaults_program != Pubkey::default(),
            StrategyError::BadConfig
        );
        require!(
            s.collateral_mint != Pubkey::default(),
            StrategyError::BadConfig
        );
        require!(s.share_mint != Pubkey::default(), StrategyError::BadConfig);
        require!(s.collateral_mint != s.share_mint, StrategyError::BadConfig);
        require!(
            s.position_nft_mint != Pubkey::default()
                && s.borrow_mint != Pubkey::default()
                && s.stable_mint != Pubkey::default(),
            StrategyError::BadConfig
        );
        require!(s.vault_id <= u16::MAX as u64, StrategyError::BadConfig);
        let kamino_any = s.kamino_program != Pubkey::default()
            || s.kamino_market != Pubkey::default()
            || s.kamino_reserve != Pubkey::default();
        if kamino_any {
            require!(
                s.kamino_program != Pubkey::default()
                    && s.kamino_market != Pubkey::default()
                    && s.kamino_reserve != Pubkey::default(),
                StrategyError::BadConfig
            );
        }
    }
    Ok(())
}

fn validate_whitelists(programs: &[Pubkey], members: &[Pubkey]) -> Result<()> {
    require!(
        programs.len() <= MAX_ALLOWED_PROGRAMS,
        StrategyError::WhitelistTooLarge
    );
    require!(
        members.len() <= MAX_MEMBERS,
        StrategyError::WhitelistTooLarge
    );
    // Never allow the strategy program itself as a CPI target.
    require!(
        !programs.contains(&crate::ID),
        StrategyError::ProgramNotAllowed
    );
    // Generic transfer/account programs are never valid CPI targets: they can
    // move vault assets to arbitrary accounts with no protocol-side witness
    // for the post-conditions to check against.
    for banned in [
        TOKEN_PROGRAM_ID,
        TOKEN_2022_PROGRAM_ID,
        ATA_PROGRAM_ID,
        SYSTEM_PROGRAM_ID,
    ] {
        require!(
            !programs.contains(&banned),
            StrategyError::ProgramNotAllowed
        );
    }
    require!(
        !members.contains(&Pubkey::default()),
        StrategyError::BadConfig
    );
    for (i, p) in programs.iter().enumerate() {
        require!(!programs[..i].contains(p), StrategyError::BadConfig);
    }
    for (i, m) in members.iter().enumerate() {
        require!(!members[..i].contains(m), StrategyError::BadConfig);
    }
    Ok(())
}

/// Replays a delegate-supplied instruction on a whitelisted program with the
/// vault PDA as the only additional signer. Convention: the callee program
/// account is the LAST remaining account; it is not forwarded as a data
/// account of the inner instruction. Delegate signatures are not forwarded:
/// only the vault signs inside the CPI. Returns the lamports the vault lost,
/// bounded by `max_lamport_drop` (zero for every ordinary protocol op).
fn invoke_vault_cpi(
    state: &StrategyState,
    remaining: &[AccountInfo],
    data: Vec<u8>,
    vault_key: Pubkey,
    vault_bump: u8,
    max_lamport_drop: u64,
) -> Result<u64> {
    let (program_info, data_accounts) = remaining
        .split_last()
        .ok_or(StrategyError::MissingAccounts)?;
    let program_id = program_info.key();
    require!(
        state.allowed_programs.contains(&program_id),
        StrategyError::ProgramNotAllowed
    );
    let metas: Vec<AccountMeta> = data_accounts
        .iter()
        .map(|info| AccountMeta {
            pubkey: info.key(),
            is_signer: info.key() == vault_key,
            is_writable: info.is_writable,
        })
        .collect();
    require!(
        metas.iter().any(|m| m.pubkey == vault_key && m.is_signer),
        StrategyError::VaultMustSign
    );
    // Vault invariants: the PDA is a dataless System-owned lamport account
    // that also holds the SOL payout pool. A whitelisted program — or any
    // program it chains into, since signer privilege propagates — could
    // otherwise hijack the account via system::assign/allocate. Token
    // post-conditions see none of that, so owner/data_len are asserted around
    // the call; lamports may only drop by the explicitly bounded rent budget.
    let vault_info = data_accounts
        .iter()
        .find(|info| info.key() == vault_key)
        .ok_or(StrategyError::MissingAccounts)?;
    require!(
        *vault_info.owner == SYSTEM_PROGRAM_ID,
        StrategyError::WrongAccount
    );
    require!(vault_info.data_len() == 0, StrategyError::WrongAccount);
    let vault_lamports_before = vault_info.lamports();
    invoke_signed(
        &Instruction {
            program_id,
            accounts: metas,
            data,
        },
        remaining,
        &[&[b"vault", &[vault_bump]]],
    )?;
    let after = vault_info.lamports();
    let dropped = vault_lamports_before.saturating_sub(after);
    require!(
        after >= vault_lamports_before.saturating_sub(max_lamport_drop),
        StrategyError::VaultDrained
    );
    require!(
        *vault_info.owner == SYSTEM_PROGRAM_ID,
        StrategyError::VaultDrained
    );
    require!(vault_info.data_len() == 0, StrategyError::VaultDrained);
    Ok(dropped)
}

/// ATA address of `owner` for `mint` under a given token program — SPL Token
/// or Token-2022, selected by the caller.
fn ata_address(owner: Pubkey, mint: Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &ATA_PROGRAM_ID,
    )
    .0
}

/// Proves `info` is the canonical ATA of `owner` for `mint` and returns its
/// token program. The account's own program owner selects the derivation —
/// a Token-2022 ATA can only exist under Token-2022, so checking `info.owner`
/// against the matched program makes a look-alike impossible.
fn require_ata_owned(info: &AccountInfo, owner: Pubkey, mint: Pubkey) -> Result<Pubkey> {
    let token_program = *info.owner;
    require!(
        token_program == TOKEN_PROGRAM_ID || token_program == TOKEN_2022_PROGRAM_ID,
        StrategyError::WrongAccount
    );
    require!(
        info.key() == ata_address(owner, mint, &token_program),
        StrategyError::WrongAccount
    );
    Ok(token_program)
}

/// Find the vault's ATA for `mint` inside the remaining accounts and return
/// its raw data — the delegate proves the account belongs to the vault by
/// construction, not by index.
fn find_ata<'info>(
    remaining: &'info [AccountInfo<'info>],
    vault: Pubkey,
    mint: Pubkey,
) -> Result<AccountInfo<'info>> {
    for token_program in [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] {
        let expected = ata_address(vault, mint, &token_program);
        if let Some(info) = remaining.iter().find(|info| info.key() == expected) {
            return Ok(info.clone());
        }
    }
    Err(StrategyError::MissingAccounts.into())
}

/// Fluid position PDA: seeds `["position", vault_id u16, position_id u32]`
/// under the vaults program.
fn position_pda(strategy: &StrategyConfig) -> Pubkey {
    Pubkey::find_program_address(
        &[
            b"position",
            &(strategy.vault_id as u16).to_le_bytes(),
            &strategy.position_id.to_le_bytes(),
        ],
        &strategy.vaults_program,
    )
    .0
}

/// Locate the configured position account in the remaining accounts and
/// prove it is the strategy's position (right PDA, right program, right
/// position mint inside the data).
fn find_position<'info>(
    remaining: &'info [AccountInfo<'info>],
    strategy: &StrategyConfig,
) -> Result<AccountInfo<'info>> {
    let expected = position_pda(strategy);
    let position = remaining
        .iter()
        .find(|info| info.key() == expected)
        .cloned()
        .ok_or(StrategyError::MissingAccounts)?;
    require!(
        position.owner == &strategy.vaults_program,
        StrategyError::WrongAccount
    );
    {
        let data = position.try_borrow_data()?;
        require!(data.len() >= POSITION_LEN, StrategyError::WrongAccount);
        require!(
            Pubkey::try_from(&data[POSITION_MINT_OFF..POSITION_MINT_OFF + 32])
                .map_err(|_| StrategyError::WrongAccount)?
                == strategy.position_nft_mint,
            StrategyError::WrongAccount
        );
    }
    Ok(position)
}

/// SPL token balance if `info` is a token account owned by `vault`, else None.
fn vault_ata_amount(info: &AccountInfo, vault: &Pubkey) -> Option<u64> {
    if info.owner != &TOKEN_PROGRAM_ID && info.owner != &TOKEN_2022_PROGRAM_ID {
        return None;
    }
    let data = info.try_borrow_data().ok()?;
    if data.len() < 165 {
        return None;
    }
    if Pubkey::try_from(&data[TA_OWNER..TA_OWNER + 32]).ok()? != *vault {
        return None;
    }
    Some(u64::from_le_bytes(
        data[TA_AMOUNT..TA_AMOUNT + 8].try_into().ok()?,
    ))
}

/// Snapshot every vault-owned token account passed in `remaining` that the
/// caller does not declare — the declared ATAs are asserted individually.
fn snapshot_undeclared_atas(
    remaining: &[AccountInfo],
    vault: Pubkey,
    exempt: &[Pubkey],
) -> Vec<(usize, u64)> {
    remaining
        .iter()
        .enumerate()
        .filter(|(_, info)| !exempt.contains(&info.key()))
        .filter_map(|(i, info)| vault_ata_amount(info, &vault).map(|amt| (i, amt)))
        .collect()
}

/// Post-condition on the ATAs the instruction did not declare: their balance
/// must not have decreased and they must still be healthy vault accounts.
/// This is what stops a crafted whitelisted CPI from routing an undeclared
/// vault token (or a delegate/close authority) out of the vault.
fn assert_undeclared_atas_intact(
    remaining: &[AccountInfo],
    vault: Pubkey,
    before: &[(usize, u64)],
) -> Result<()> {
    for (i, amt) in before {
        let info = &remaining[*i];
        let after = token_amount(info)?;
        // A vault-owned token account that is NOT the canonical ATA for its
        // own mint is a funds-stranding sink: no flow at all is allowed there.
        // Canonical vault ATAs may receive inflows, but never lose funds.
        let data = info.try_borrow_data()?;
        let mint = Pubkey::try_from(&data[0..32]).map_err(|_| StrategyError::WrongAccount)?;
        let canonical = ata_address(vault, mint, info.owner);
        if info.key() == canonical {
            require!(after >= *amt, StrategyError::UndeclaredOutflow);
        } else {
            require!(after == *amt, StrategyError::UndeclaredOutflow);
        }
        assert_healthy_ata(info, vault)?;
    }
    // Vault ATAs CREATED during the CPI are not in `before` — a whitelisted
    // program could otherwise leave one behind with a delegate or close
    // authority set, a deferred drain the snapshot would never see.
    for (i, info) in remaining.iter().enumerate() {
        if before.iter().all(|(j, _)| *j != i) && vault_ata_amount(info, &vault).is_some() {
            assert_healthy_ata(info, vault)?;
        }
    }
    Ok(())
}

/// Raw balance of an SPL token account. Fails if the account is not a real
/// token account (wrong owner program or too small).
fn token_amount(ata: &AccountInfo) -> Result<u64> {
    require!(
        ata.owner == &TOKEN_PROGRAM_ID || ata.owner == &TOKEN_2022_PROGRAM_ID,
        StrategyError::WrongAccount
    );
    let data = ata.try_borrow_data()?;
    require!(data.len() >= 165, StrategyError::WrongAccount);
    Ok(u64::from_le_bytes(
        data[TA_AMOUNT..TA_AMOUNT + 8].try_into().unwrap(),
    ))
}

fn assert_token_amount(ata: &AccountInfo, expected: u64, err: StrategyError) -> Result<()> {
    if token_amount(ata)? != expected {
        return Err(err.into());
    }
    Ok(())
}

/// Inflow-only post-condition: the ATA balance must have increased by at
/// least `expected`. Outflows have no approximate branch anywhere in the
/// program — every declared vault outflow uses the exact helper.
fn assert_delta(ata: &AccountInfo, before: u64, expected: i64, err: StrategyError) -> Result<()> {
    if expected < 0 {
        return Err(err.into());
    }
    let delta = token_amount(ata)? as i128 - before as i128;
    if delta < expected as i128 {
        return Err(err.into());
    }
    Ok(())
}

/// Strict version: the delta must equal `expected` exactly.
fn assert_delta_exact(
    ata: &AccountInfo,
    before: u64,
    expected: i64,
    err: StrategyError,
) -> Result<()> {
    let delta = token_amount(ata)? as i128 - before as i128;
    if delta != expected as i128 {
        return Err(err.into());
    }
    Ok(())
}

/// A healthy vault ATA: owned by the vault PDA, no delegate, no close
/// authority — checked after every CPI so nothing can hijack the account.
fn assert_healthy_ata(ata: &AccountInfo, vault: Pubkey) -> Result<()> {
    require!(
        ata.owner == &TOKEN_PROGRAM_ID || ata.owner == &TOKEN_2022_PROGRAM_ID,
        StrategyError::WrongAccount
    );
    let data = ata.try_borrow_data()?;
    require!(data.len() >= 165, StrategyError::WrongAccount);
    require!(
        Pubkey::try_from(&data[TA_OWNER..TA_OWNER + 32])
            .map_err(|_| StrategyError::WrongAccount)?
            == vault,
        StrategyError::WrongAccount
    );
    require!(
        data[TA_STATE] == TA_INITIALIZED,
        StrategyError::WrongAccount
    );
    require!(
        u32::from_le_bytes(
            data[TA_DELEGATE_TAG..TA_DELEGATE_TAG + 4]
                .try_into()
                .unwrap()
        ) == 0,
        StrategyError::AtaHijacked
    );
    require!(
        u32::from_le_bytes(
            data[TA_CLOSE_AUTH_TAG..TA_CLOSE_AUTH_TAG + 4]
                .try_into()
                .unwrap()
        ) == 0,
        StrategyError::AtaHijacked
    );
    Ok(())
}

/// Whether `destination` is the ATA of a whitelisted member for `mint`.
fn is_member_ata(state: &StrategyState, destination: &Pubkey, mint: Pubkey) -> bool {
    state.member_whitelist.iter().any(|member| {
        [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]
            .iter()
            .any(|token_program| ata_address(*member, mint, token_program) == *destination)
    })
}

/// SPL Mint decimals: mint_authority COption(36) + supply u64 + decimals u8
/// at offset 44 — identical base layout on Token and Token-2022 (extension
/// data lives past byte 82). `is_initialized` at 45 must be set.
fn mint_decimals(mint: &AccountInfo) -> Result<u8> {
    require!(
        mint.owner == &TOKEN_PROGRAM_ID || mint.owner == &TOKEN_2022_PROGRAM_ID,
        StrategyError::WrongAccount
    );
    let data = mint.try_borrow_data()?;
    require!(data.len() >= 82, StrategyError::WrongAccount);
    require!(data[45] != 0, StrategyError::WrongAccount);
    Ok(data[44])
}

/// TransferChecked — required for Token-2022 mints carrying a transfer-fee
/// extension (plain Transfer is rejected there) and strictly safer: the mint
/// account authenticates the token program and the decimals guard the amount.
fn spl_transfer_checked_ix(
    token_program: &Pubkey,
    source: Pubkey,
    mint: Pubkey,
    destination: Pubkey,
    authority: Pubkey,
    amount: u64,
    decimals: u8,
) -> Instruction {
    let mut data = Vec::with_capacity(10);
    data.push(12u8); // TransferChecked — same discriminator on SPL Token and Token-2022.
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(decimals);
    Instruction {
        program_id: *token_program,
        accounts: vec![
            AccountMeta::new(source, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new(destination, false),
            AccountMeta::new_readonly(authority, true),
        ],
        data,
    }
}

/// ATA program `CreateIdempotent` — creates the account if missing, no-ops
/// otherwise. Lets `deposit` guarantee the member's share ATA exists in the
/// same transaction, so the delegate never has to fund member rent.
fn create_ata_ix(
    payer: Pubkey,
    ata: Pubkey,
    owner: Pubkey,
    mint: Pubkey,
    token_program: &Pubkey,
) -> Instruction {
    Instruction {
        program_id: ATA_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new(ata, false),
            AccountMeta::new_readonly(owner, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(*token_program, false),
        ],
        data: vec![1u8], // CreateIdempotent
    }
}

/// Rolling-window allowance for SOL payouts (hourly buckets).
fn spend_allowance(state: &mut StrategyState, amount: u64) -> Result<()> {
    let tx_cap = state.tx_cap_lamports;
    let window_cap = state.daily_cap_lamports;
    spend_window(state, amount, tx_cap, window_cap, WindowKind::Sol)
}

fn token_cap_index(state: &StrategyState, mint: Pubkey) -> Result<usize> {
    // Strategy position NFTs and share mints are never payable, independently
    // of configuration — this runtime check backs the two validation layers.
    for strategy in &state.strategies {
        require!(
            mint != strategy.position_nft_mint && mint != strategy.share_mint,
            StrategyError::StrategyAssetNotSweepable
        );
    }
    state
        .token_caps
        .iter()
        .position(|cap| cap.mint == mint)
        .ok_or(StrategyError::MintPairNotAllowed.into())
}

fn spend_token_allowance(state: &mut StrategyState, mint: Pubkey, amount: u64) -> Result<()> {
    let index = token_cap_index(state, mint)?;
    let cap = state.token_caps[index].daily_cap;
    spend_window(state, amount, cap, cap, WindowKind::Token(index))
}

enum WindowKind {
    Sol,
    Token(usize),
    /// Per-mint-pair swap allowance — bounds the daily input volume a
    /// compromised delegate can route through deliberately bad fills.
    Swap(usize),
}

/// Pure rolling-window accounting, split from Clock so every expiry edge is
/// unit-testable. `window_start_hour` is the oldest hour still counted; after
/// stale buckets are cleared it jumps to `max(old + stale, hour - 23)`, so a
/// long idle period cannot resurrect multiple cleared daily caps in one hour.
#[allow(clippy::too_many_arguments)]
fn spend_window_at(
    hour: i64,
    window_start_hour: i64,
    spent_sol_hourly: &mut [u64; 24],
    spent_token_hourly: &mut [u64],
    spent_swap_hourly: &mut [u64],
    amount: u64,
    tx_cap: u64,
    window_cap: u64,
    window: WindowKind,
) -> Result<i64> {
    require!(amount <= tx_cap, StrategyError::TxCapExceeded);
    let mut ws = if window_start_hour == 0 {
        hour
    } else {
        window_start_hour
    };
    let elapsed = hour.saturating_sub(ws);
    // elapsed < 24 → nothing is stale. Clamp BEFORE the usize cast: a
    // negative i64 would otherwise wrap to ~2^64 and hang the program on-CU.
    let stale = elapsed.saturating_sub(23).clamp(0, 24) as usize;
    if stale > 0 {
        if elapsed >= 47 {
            // More than two full bucket cycles idle: hour arithmetic alone
            // cannot prove which modulo slot an ancient spend occupies, so
            // clear every bucket. The window then restarts at hour-23.
            spent_sol_hourly.fill(0);
            spent_token_hourly.fill(0);
            spent_swap_hourly.fill(0);
        } else {
            for i in 0..stale {
                let idx = ((ws + i as i64) % 24) as usize;
                spent_sol_hourly[idx] = 0;
                for cap in 0..MAX_TOKEN_CAPS {
                    let at = cap * 24 + idx;
                    if at < spent_token_hourly.len() {
                        spent_token_hourly[at] = 0;
                    }
                }
                for pair in 0..MAX_MINT_PAIRS {
                    let at = pair * 24 + idx;
                    if at < spent_swap_hourly.len() {
                        spent_swap_hourly[at] = 0;
                    }
                }
            }
        }
        ws = (ws.saturating_add(stale as i64)).max(hour.saturating_sub(23));
    }
    let buckets: &mut [u64] = match window {
        WindowKind::Sol => &mut spent_sol_hourly[..],
        WindowKind::Token(index) => &mut spent_token_hourly[index * 24..(index + 1) * 24],
        WindowKind::Swap(pair) => &mut spent_swap_hourly[pair * 24..(pair + 1) * 24],
    };
    let spent: u64 = buckets.iter().fold(0u64, |a, b| a.saturating_add(*b));
    require!(
        spent.saturating_add(amount) <= window_cap,
        StrategyError::DailyCapExceeded
    );
    let idx = (hour % 24) as usize;
    buckets[idx] = buckets[idx].saturating_add(amount);
    Ok(ws)
}

fn spend_window(
    state: &mut StrategyState,
    amount: u64,
    tx_cap: u64,
    window_cap: u64,
    window: WindowKind,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let hour = now.div_euclid(HOUR_SECS);
    let window_start_hour = state.window_start_hour;
    let spent_sol_hourly = &mut state.spent_sol_hourly;
    let spent_token_hourly = &mut state.spent_token_hourly;
    let spent_swap_hourly = &mut state.spent_swap_hourly;
    state.window_start_hour = spend_window_at(
        hour,
        window_start_hour,
        spent_sol_hourly,
        spent_token_hourly,
        spent_swap_hourly,
        amount,
        tx_cap,
        window_cap,
        window,
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// accounts & state
// ---------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitializeArgs {
    pub admin: Pubkey,
    pub delegate: Pubkey,
    pub guardian: Pubkey,
    pub treasury: Pubkey,
    pub allowed_programs: Vec<Pubkey>,
    pub member_whitelist: Vec<Pubkey>,
    pub strategies: Vec<StrategyConfig>,
    pub allowed_mint_pairs: Vec<MintPair>,
    pub daily_cap_lamports: u64,
    pub tx_cap_lamports: u64,
    pub token_caps: Vec<TokenCap>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct StrategyConfig {
    /// Jupiter Lend vault id (52 = JUPSOL/USDT, 50 = JLP/USDT).
    pub vault_id: u64,
    /// Position id — the NFT id of the leveraged position (124, 161…).
    pub position_id: u32,
    /// Jupiter Lend vaults program this position lives on.
    pub vaults_program: Pubkey,
    /// Position NFT mint held by the strategy vault.
    pub position_nft_mint: Pubkey,
    /// Collateral mint (JUPSOL or JLP).
    pub collateral_mint: Pubkey,
    /// Borrow mint (USDT).
    pub borrow_mint: Pubkey,
    /// Yield mint supplied to Kamino (USDG).
    pub stable_mint: Pubkey,
    /// Kamino klend program, market and reserve. Default keys mean the
    /// strategy has no Kamino leg; when one is set all three must be set.
    pub kamino_program: Pubkey,
    pub kamino_market: Pubkey,
    pub kamino_reserve: Pubkey,
    /// Share token minted back to depositors (FSOL / FLIP). Issuance is
    /// denominated in collateral units and scaled by the decimal difference,
    /// enforced by `issue_shares` against `member_deposit.pending`.
    pub share_mint: Pubkey,
    /// Hard ceiling on program-originated debt principal, in borrow-mint
    /// base units. The ceiling intentionally excludes pre-existing debt and
    /// interest: it bounds what this program itself borrowed.
    pub max_debt: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct TokenCap {
    pub mint: Pubkey,
    pub daily_cap: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MintPair {
    pub from: Pubkey,
    pub to: Pubkey,
    pub from_decimals: u8,
    pub to_decimals: u8,
    /// Maximum allowed input/output deviation in basis points. For
    /// near-equivalent stables (USDT↔USDG) set ~50: `swap` then requires
    /// `min_out` above the decimal-scaled amount times
    /// `(1 - max_deviation_bps/10000)`, so a compromised delegate cannot route
    /// a deliberately bad fill. 0 = no bound.
    pub max_deviation_bps: u16,
    /// Maximum input units swappable per rolling 24h on this pair. Bounds
    /// what a compromised delegate can burn through deliberately bad fills
    /// before the guardian pauses — 0 disables the pair.
    pub daily_cap: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum FlowDirection {
    Supply,
    Withdraw,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub enum ConfigChange {
    AllowedPrograms {
        programs: Vec<Pubkey>,
    },
    MemberWhitelist {
        members: Vec<Pubkey>,
    },
    Treasury {
        treasury: Pubkey,
    },
    Delegate {
        delegate: Pubkey,
    },
    Caps {
        daily_lamports: u64,
        tx_lamports: u64,
    },
    Strategies {
        strategies: Vec<StrategyConfig>,
    },
    MintPairs {
        pairs: Vec<MintPair>,
    },
    // Appended last: borsh encodes the variant index, so inserting earlier
    // would renumber every existing variant.
    Admin {
        admin: Pubkey,
    },
    // Appended after Admin: borsh encodes variant indexes, so new variants
    // must never be inserted earlier.
    TokenCaps {
        caps: Vec<TokenCap>,
    },
    Guardian {
        guardian: Pubkey,
    },
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct PendingConfig {
    pub eta: i64,
    pub change: ConfigChange,
}

#[account]
pub struct StrategyState {
    pub admin: Pubkey,
    pub delegate: Pubkey,
    pub guardian: Pubkey,
    pub treasury: Pubkey,
    pub paused: bool,
    pub allowed_programs: Vec<Pubkey>,
    pub member_whitelist: Vec<Pubkey>,
    pub strategies: Vec<StrategyConfig>,
    pub allowed_mint_pairs: Vec<MintPair>,
    pub daily_cap_lamports: u64,
    pub tx_cap_lamports: u64,
    /// Per-mint payout caps. A mint without an entry is not payable.
    pub token_caps: Vec<TokenCap>,
    /// Program-originated debt principal per strategy. Excludes pre-existing
    /// debt and interest by design — it is the principal this program borrowed.
    pub strategy_debt: [u64; MAX_STRATEGIES],
    /// Aggregate unissued collateral per strategy, reserved from redemptions.
    pub pending_total: [u64; MAX_STRATEGIES],
    /// Rolling 24h windows, hourly buckets — SOL and tokens are accounted
    /// separately so a SOL payout can never eat the token budget.
    pub spent_sol_hourly: [u64; 24],
    /// Per-cap-token spend, indexed `cap_index * 24 + hour % 24` with a fixed
    /// MAX_TOKEN_CAPS stride so cap replacement can reset the whole vector.
    pub spent_token_hourly: Vec<u64>,
    /// Per-mint-pair swap input spend, indexed `pair_index * 24 + hour % 24`.
    /// A Vec (heap) keeps the 3KB of buckets off the 4KB BPF stack.
    pub spent_swap_hourly: Vec<u64>,
    pub window_start_hour: i64,
    pub pending: Option<PendingConfig>,
    pub proposed_admin: Option<Pubkey>,
    pub vault_bump: u8,
    pub bump: u8,
}

impl StrategyState {
    // discriminator + fixed fields + worst-case vecs. The largest pending
    // variant is MemberWhitelist (4 + 32*64 payload bytes); TokenCaps,
    // Strategies and MintPairs are smaller. Total must stay below the
    // 10,240-byte CPI-init limit — enforced by a unit test.
    pub const SPACE: usize = 8
        + 32 * 4
        + 1
        + 4
        + 32 * MAX_ALLOWED_PROGRAMS
        + 4
        + 32 * MAX_MEMBERS
        + 4
        + 308 * MAX_STRATEGIES
        + 4
        + 76 * MAX_MINT_PAIRS
        + 8
        + 8
        + 4
        + 40 * MAX_TOKEN_CAPS
        + 8 * MAX_STRATEGIES
        + 8 * MAX_STRATEGIES
        + 8 * 24
        + 4
        + 8 * 24 * MAX_TOKEN_CAPS
        + 4
        + 8 * 24 * MAX_MINT_PAIRS
        + 8
        + 1
        + 8
        + 1
        + 4
        + 32 * MAX_MEMBERS
        + 1
        + 32
        + 1
        + 1
        + 64;
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = StrategyState::SPACE,
        seeds = [b"state"],
        bump,
    )]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: the strategy vault PDA that owns positions and token accounts.
    #[account(seeds = [b"vault"], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: this program's executable account — verified against crate::ID.
    #[account(address = crate::ID)]
    pub this_program: UncheckedAccount<'info>,
    /// CHECK: the program's ProgramData account (proves upgrade authority).
    /// Owner and PDA address verified in the handler.
    #[account(owner = anchor_lang::solana_program::bpf_loader_upgradeable::ID)]
    pub program_data: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ProtocolOp<'info> {
    #[account(constraint = caller.key() == state.delegate @ StrategyError::NotDelegate)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: validated by seeds; becomes the forced signer in the CPI.
    /// Mutable because kamino_init may spend a bounded rent amount.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Payout<'info> {
    #[account(constraint = caller.key() == state.delegate @ StrategyError::NotDelegate)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: validated by seeds.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: must be in `member_whitelist` — enforced in the handler.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PayoutToken<'info> {
    #[account(constraint = caller.key() == state.delegate @ StrategyError::NotDelegate)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: validated by seeds.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: must be the vault ATA for `mint` — enforced in the handler.
    #[account(mut)]
    pub source: UncheckedAccount<'info>,
    /// CHECK: must be a member's ATA for `mint` — enforced in the handler.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    /// CHECK: SPL Token or Token-2022 program — verified against `source` in
    /// the handler (the mint's owner decides which).
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: the mint account itself — key verified against the `mint` arg;
    /// decimals read for TransferChecked.
    pub mint_info: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Sweep<'info> {
    #[account(constraint = caller.key() == state.delegate @ StrategyError::NotDelegate)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: validated by seeds.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: must be the vault ATA for `mint`.
    #[account(mut)]
    pub source: UncheckedAccount<'info>,
    /// CHECK: must be the treasury ATA for `mint`.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    /// CHECK: SPL Token or Token-2022 program — verified against `source`.
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: the mint account itself — key verified against the `mint` arg;
    /// decimals read for TransferChecked.
    pub mint_info: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct GuardianOnly<'info> {
    #[account(constraint = caller.key() == state.guardian @ StrategyError::NotGuardian)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(constraint = caller.key() == state.admin @ StrategyError::NotAdmin)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
}

/// Member-facing deposit: the member signs, collateral moves member ATA →
/// vault ATA, `member_deposit` records what they are owed in share units.
#[derive(Accounts)]
#[instruction(strategy_index: u8)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub member: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: mint binding is verified against the strategy inside the handler.
    #[account(mut)]
    pub member_ata: UncheckedAccount<'info>,
    /// CHECK: derived and checked inside the handler.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: must be the vault ATA for the strategy collateral mint (checked).
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    /// CHECK: must equal state.delegate — receives the member tip (checked).
    #[account(mut)]
    pub delegate: UncheckedAccount<'info>,
    /// CHECK: must equal the strategy's share_mint (checked in handler).
    pub share_mint: UncheckedAccount<'info>,
    /// CHECK: the member's share ATA — created idempotently by this ix so the
    /// member (not the delegate) pays its rent (checked in handler).
    #[account(mut)]
    pub member_share_ata: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = member,
        space = MemberDeposit::SPACE,
        seeds = [b"deposit", member.key().as_ref(), &[strategy_index]],
        bump,
    )]
    pub member_deposit: Box<Account<'info, MemberDeposit>>,
    /// CHECK: token program of the collateral ATA — SPL Token or Token-2022,
    /// verified against `member_ata` in the handler.
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: token program of the share mint — must equal `share_mint.owner`
    /// (verified in the handler); required to create the member's share ATA.
    pub share_token_program: UncheckedAccount<'info>,
    /// CHECK: pinned to the system program id.
    #[account(address = SYSTEM_PROGRAM_ID)]
    pub system_program: UncheckedAccount<'info>,
    /// CHECK: pinned to the canonical ATA program id.
    #[account(address = ATA_PROGRAM_ID)]
    pub ata_program: UncheckedAccount<'info>,
    /// CHECK: the collateral mint account — key verified against the
    /// strategy inside the handler; decimals read for TransferChecked.
    pub collateral_mint: UncheckedAccount<'info>,
}

/// Delegate-issued share payout tied to a recorded deposit — no whitelist
/// needed: the destination is derived from `member_deposit.member` itself.
#[derive(Accounts)]
pub struct IssueShares<'info> {
    #[account(constraint = caller.key() == state.delegate @ StrategyError::NotDelegate)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: PDA authority over the vault ATAs.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"deposit", member_deposit.member.as_ref(), &[member_deposit.strategy]],
        bump = member_deposit.bump,
    )]
    pub member_deposit: Box<Account<'info, MemberDeposit>>,
    /// CHECK: must be the vault ATA for the strategy share mint (checked).
    #[account(mut)]
    pub source: UncheckedAccount<'info>,
    /// CHECK: must be the depositor ATA for the strategy share mint (checked).
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    /// CHECK: SPL Token or Token-2022 — verified against `source`.
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: the share mint account — key verified against the strategy in
    /// the handler; decimals read for TransferChecked.
    pub share_mint: UncheckedAccount<'info>,
    /// CHECK: the collateral mint account — key verified against the strategy;
    /// its decimals define the share scaling factor.
    pub collateral_mint: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(strategy_index: u8)]
pub struct CancelDeposit<'info> {
    #[account(mut)]
    pub member: Signer<'info>,
    #[account(mut, seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: validated by seeds.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"deposit", member.key().as_ref(), &[strategy_index]],
        bump = member_deposit.bump,
    )]
    pub member_deposit: Box<Account<'info, MemberDeposit>>,
    /// CHECK: canonical member collateral ATA, verified in the handler.
    #[account(mut)]
    pub member_ata: UncheckedAccount<'info>,
    /// CHECK: canonical vault collateral ATA, verified in the handler.
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    /// CHECK: token program resolved from the vault ATA.
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: strategy collateral mint, verified in the handler.
    pub collateral_mint: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(strategy_index: u8)]
pub struct RedeemShares<'info> {
    #[account(mut)]
    pub member: Signer<'info>,
    #[account(seeds = [b"state"], bump = state.bump)]
    pub state: Box<Account<'info, StrategyState>>,
    /// CHECK: validated by seeds.
    #[account(mut, seeds = [b"vault"], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"deposit", member.key().as_ref(), &[strategy_index]],
        bump = member_deposit.bump,
    )]
    pub member_deposit: Box<Account<'info, MemberDeposit>>,
    /// CHECK: canonical member collateral ATA, verified in the handler.
    #[account(mut)]
    pub member_collateral_ata: UncheckedAccount<'info>,
    /// CHECK: canonical vault collateral ATA, verified in the handler.
    #[account(mut)]
    pub vault_collateral_ata: UncheckedAccount<'info>,
    /// CHECK: canonical member share ATA, verified in the handler.
    #[account(mut)]
    pub member_share_ata: UncheckedAccount<'info>,
    /// CHECK: canonical vault share ATA, verified in the handler.
    #[account(mut)]
    pub vault_share_ata: UncheckedAccount<'info>,
    /// CHECK: collateral token program resolved from the vault ATA.
    pub collateral_token_program: UncheckedAccount<'info>,
    /// CHECK: share token program resolved from the vault ATA.
    pub share_token_program: UncheckedAccount<'info>,
    /// CHECK: strategy collateral mint, verified in the handler.
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: strategy share mint, verified in the handler.
    pub share_mint: UncheckedAccount<'info>,
}

/// Per-member pending deposit: collateral base units owed back as share
/// tokens. Created on `deposit`, drained by `issue_shares` — the on-chain
/// witness that makes collateral-denominated issuance enforceable.
#[account]
pub struct MemberDeposit {
    pub member: Pubkey,
    pub strategy: u8,
    pub pending: u64,
    /// Collateral/share mints captured at deposit time — later strategy
    /// migrations cannot redirect an existing deposit to another asset.
    pub collateral_mint: Pubkey,
    pub share_mint: Pubkey,
    /// Collateral units already issued as shares and therefore redeemable.
    pub issued: u64,
    pub bump: u8,
}

impl MemberDeposit {
    pub const SPACE: usize = 8 + 32 + 1 + 8 + 32 + 32 + 8 + 1;
}

// ---------------------------------------------------------------------------
// events & errors
// ---------------------------------------------------------------------------

#[event]
pub struct Initialized {
    pub admin: Pubkey,
    pub delegate: Pubkey,
}
#[event]
pub struct JlOperate {
    pub strategy: u8,
    pub col_delta: i64,
    pub debt_delta: i64,
}
#[event]
pub struct KaminoFlow {
    pub strategy: u8,
    pub direction: FlowDirection,
    pub amount: u64,
}
#[event]
pub struct Swap {
    pub in_mint: Pubkey,
    pub out_mint: Pubkey,
    pub amount: u64,
    pub min_out: u64,
}
#[event]
pub struct PayoutSent {
    pub destination: Pubkey,
    pub amount: u64,
}
#[event]
pub struct TokenPayoutSent {
    pub destination: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}
#[event]
pub struct Swept {
    pub mint: Pubkey,
    pub amount: u64,
}
#[event]
pub struct Paused {}
#[event]
pub struct Unpaused {}
#[event]
pub struct DelegateChanged {
    pub delegate: Pubkey,
}
#[event]
pub struct ConfigScheduled {
    pub eta: i64,
    pub change: ConfigChange,
}
#[event]
pub struct ConfigApplied {}
#[event]
pub struct PendingCanceled {}
#[event]
pub struct AdminProposed {
    pub new_admin: Pubkey,
}
#[event]
pub struct AdminAccepted {
    pub admin: Pubkey,
}
#[event]
pub struct Deposited {
    pub member: Pubkey,
    pub strategy: u8,
    pub amount: u64,
    pub pending: u64,
}
#[event]
pub struct SharesIssued {
    pub member: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub remaining: u64,
}

#[event]
pub struct DepositCanceled {
    pub member: Pubkey,
    pub strategy: u8,
    pub amount: u64,
}
#[event]
pub struct SharesRedeemed {
    pub member: Pubkey,
    pub strategy: u8,
    pub amount: u64,
    pub remaining: u64,
}

#[error_code]
pub enum StrategyError {
    #[msg("an undeclared vault token account lost funds during the CPI")]
    UndeclaredOutflow,
    #[msg("strategy is paused")]
    Paused,
    #[msg("target program is not whitelisted")]
    ProgramNotAllowed,
    #[msg("vault PDA must appear as a signer in the CPI")]
    VaultMustSign,
    #[msg("destination is not a whitelisted member")]
    NotWhitelisted,
    #[msg("daily cap exceeded")]
    DailyCapExceeded,
    #[msg("per-transaction cap exceeded")]
    TxCapExceeded,
    #[msg("whitelist too large")]
    WhitelistTooLarge,
    #[msg("caller is not the delegate")]
    NotDelegate,
    #[msg("caller is not the admin")]
    NotAdmin,
    #[msg("caller is not the guardian")]
    NotGuardian,
    #[msg("caller is not the upgrade authority")]
    NotUpgradeAuthority,
    #[msg("could not read program data account")]
    BadProgramData,
    #[msg("unknown strategy index")]
    UnknownStrategy,
    #[msg("borrow exceeds the configured debt ceiling")]
    DebtCeilingExceeded,
    #[msg("collateral flow does not match the declared delta")]
    BadCollateralFlow,
    #[msg("debt flow does not match the declared delta")]
    BadDebtFlow,
    #[msg("stable flow does not match the declared direction")]
    BadStableFlow,
    #[msg("swap input flow does not match the declared amount")]
    BadSwapFlow,
    #[msg("swap output did not land in the vault ATA")]
    BadSwapOut,
    #[msg("position NFT is no longer vault-owned")]
    PositionMoved,
    #[msg("unexpected or wrong account")]
    WrongAccount,
    #[msg("vault token account was hijacked (delegate or close authority set)")]
    AtaHijacked,
    #[msg("mint pair is not allowed")]
    MintPairNotAllowed,
    #[msg("expected accounts are missing")]
    MissingAccounts,
    #[msg("no pending config change")]
    NothingPending,
    #[msg("timelock has not elapsed")]
    TimelockNotReady,
    #[msg("caller is not the proposed admin")]
    NotProposedAdmin,
    #[msg("invalid configuration")]
    BadConfig,
    #[msg("tip exceeds the per-deposit delegate tip cap")]
    TipTooLarge,
    #[msg("tip below the required minimum — deposits fund the keeper")]
    TipTooSmall,
    #[msg("a config change is already scheduled")]
    PendingExists,
    #[msg("payout exceeds the member's recorded deposit")]
    InsufficientDeposit,
    #[msg("min_out below the pair's deviation bound")]
    MinOutTooLow,
    #[msg("vault lamports, owner or data changed during the CPI")]
    VaultDrained,
    #[msg("strategy-critical mints cannot be swept")]
    StrategyAssetNotSweepable,
    #[msg("pending config change expired and can no longer be applied")]
    PendingExpired,
}

// ---------------------------------------------------------------------------
// unit tests (pure helpers — on-chain paths are covered by tests/poc-local.ts
// and the mainnet fork suite)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn operate_data(col: i128, debt: i128, transfer: Option<u8>) -> Vec<u8> {
        let mut data = OPERATE_DISC.to_vec();
        data.extend_from_slice(&col.to_le_bytes());
        data.extend_from_slice(&debt.to_le_bytes());
        match transfer {
            None => data.push(0),
            Some(kind) => {
                data.push(1);
                data.push(kind);
            }
        }
        data.extend_from_slice(&0u32.to_le_bytes());
        data
    }

    struct OperateFixture {
        vaults_program: Pubkey,
        vault: Pubkey,
        col_ata: Pubkey,
        debt_ata: Pubkey,
        position: Pubkey,
        nft_ata: Pubkey,
        accounts: Vec<Pubkey>,
    }

    fn operate_fixture() -> OperateFixture {
        let vaults_program = Pubkey::new_unique();
        let vault = Pubkey::new_unique();
        let col_ata = Pubkey::new_unique();
        let debt_ata = Pubkey::new_unique();
        let position = Pubkey::new_unique();
        let nft_ata = Pubkey::new_unique();
        let mut accounts = (0..35).map(|_| Pubkey::new_unique()).collect::<Vec<_>>();
        accounts[0] = vault;
        accounts[1] = col_ata;
        accounts[2] = debt_ata;
        accounts[3] = vault;
        accounts[4] = debt_ata;
        accounts[5] = col_ata;
        accounts[11] = position;
        accounts[12] = nft_ata;
        accounts[26] = vaults_program;
        accounts[27] = vaults_program;
        OperateFixture {
            vaults_program,
            vault,
            col_ata,
            debt_ata,
            position,
            nft_ata,
            accounts,
        }
    }

    fn validate_operate(fixture: &OperateFixture, data: &[u8], col: i64, debt: i64) -> Result<()> {
        validate_operate_instruction(
            data,
            &fixture.accounts,
            fixture.vaults_program,
            fixture.vault,
            fixture.col_ata,
            fixture.debt_ata,
            fixture.position,
            fixture.nft_ata,
            col,
            debt,
        )
    }

    #[test]
    fn operate_parser_and_pins_accept_keeper_shape() {
        let fixture = operate_fixture();
        for transfer in [None, Some(0), Some(1)] {
            let data = operate_data(1000, -500, transfer);
            assert!(validate_operate(&fixture, &data, 1000, -500).is_ok());
        }
    }

    #[test]
    fn operate_parser_rejects_hostile_or_mismatched_shapes() {
        let fixture = operate_fixture();
        let good = operate_data(1000, 500, None);

        let mut recipient_attack = fixture.clone_accounts();
        recipient_attack[3] = Pubkey::new_unique();
        assert!(validate_operate_instruction(
            &good,
            &recipient_attack,
            fixture.vaults_program,
            fixture.vault,
            fixture.col_ata,
            fixture.debt_ata,
            fixture.position,
            fixture.nft_ata,
            1000,
            500,
        )
        .is_err());

        assert!(validate_operate(&fixture, &operate_data(1000, 500, Some(2)), 1000, 500).is_err());

        let mut claim_accounts = fixture.clone_accounts();
        claim_accounts[26] = Pubkey::new_unique();
        assert!(validate_operate_instruction(
            &good,
            &claim_accounts,
            fixture.vaults_program,
            fixture.vault,
            fixture.col_ata,
            fixture.debt_ata,
            fixture.position,
            fixture.nft_ata,
            1000,
            500,
        )
        .is_err());

        let mut wrong_position = fixture.clone_accounts();
        wrong_position[11] = Pubkey::new_unique();
        assert!(validate_operate_instruction(
            &good,
            &wrong_position,
            fixture.vaults_program,
            fixture.vault,
            fixture.col_ata,
            fixture.debt_ata,
            fixture.position,
            fixture.nft_ata,
            1000,
            500,
        )
        .is_err());

        assert!(
            validate_operate(&fixture, &operate_data(i128::MIN, 500, None), 1000, 500).is_err()
        );
        assert!(validate_operate(&fixture, &operate_data(1001, 500, None), 1000, 500).is_err());
        assert!(validate_operate(&fixture, &operate_data(1000, 501, None), 1000, 500).is_err());
    }

    trait CloneAccounts {
        fn clone_accounts(&self) -> Vec<Pubkey>;
    }
    impl CloneAccounts for OperateFixture {
        fn clone_accounts(&self) -> Vec<Pubkey> {
            self.accounts.clone()
        }
    }

    #[test]
    fn klend_flow_validators_pin_protocol_accounts() {
        let vault = Pubkey::new_unique();
        let market = Pubkey::new_unique();
        let reserve = Pubkey::new_unique();
        let stable_ata = Pubkey::new_unique();
        let mut accounts = (0..14).map(|_| Pubkey::new_unique()).collect::<Vec<_>>();
        accounts[0] = vault;
        accounts[2] = market;
        accounts[4] = reserve;
        accounts[9] = stable_ata;

        let mut deposit = KLEND_DEPOSIT_DISC.to_vec();
        deposit.extend_from_slice(&1_000u64.to_le_bytes());
        assert!(validate_kamino_flow_instruction(
            &deposit,
            &accounts,
            FlowDirection::Supply,
            1_000,
            vault,
            market,
            reserve,
            stable_ata,
        )
        .is_ok());

        let mut bad_amount = KLEND_DEPOSIT_DISC.to_vec();
        bad_amount.extend_from_slice(&999u64.to_le_bytes());
        assert!(validate_kamino_flow_instruction(
            &bad_amount,
            &accounts,
            FlowDirection::Supply,
            1_000,
            vault,
            market,
            reserve,
            stable_ata,
        )
        .is_err());

        let mut withdraw = KLEND_WITHDRAW_DISC.to_vec();
        withdraw.extend_from_slice(&u64::MAX.to_le_bytes());
        assert!(validate_kamino_flow_instruction(
            &withdraw,
            &accounts,
            FlowDirection::Withdraw,
            1_000,
            vault,
            market,
            reserve,
            stable_ata,
        )
        .is_ok());

        for index in [2, 4, 9] {
            let mut bad = accounts.clone();
            bad[index] = Pubkey::new_unique();
            assert!(validate_kamino_flow_instruction(
                &withdraw,
                &bad,
                FlowDirection::Withdraw,
                1_000,
                vault,
                market,
                reserve,
                stable_ata,
            )
            .is_err());
        }
        assert!(validate_kamino_flow_instruction(
            &deposit,
            &accounts,
            FlowDirection::Withdraw,
            1_000,
            vault,
            market,
            reserve,
            stable_ata,
        )
        .is_err());
    }

    #[test]
    fn kamino_init_validator_accepts_only_pinned_setup_instructions() {
        let vault = Pubkey::new_unique();
        let market = Pubkey::new_unique();
        let reserve = Pubkey::new_unique();
        let mut accounts = (0..11).map(|_| Pubkey::new_unique()).collect::<Vec<_>>();
        accounts[0] = vault;
        accounts[1] = vault;
        accounts[3] = market;
        accounts[4] = reserve;
        accounts[7] = market;
        for disc in [
            KLEND_INIT_USER_METADATA_DISC,
            KLEND_INIT_OBLIGATION_DISC,
            KLEND_INIT_FARMS_DISC,
        ] {
            assert!(
                validate_kamino_init_instruction(&disc, &accounts, vault, market, reserve).is_ok()
            );
        }
        assert!(validate_kamino_init_instruction(
            &KLEND_INIT_USER_METADATA_DISC,
            &accounts[..6],
            vault,
            market,
            reserve
        )
        .is_ok());
        assert!(validate_kamino_init_instruction(
            &KLEND_DEPOSIT_DISC,
            &accounts,
            vault,
            market,
            reserve
        )
        .is_err());
        let mut bad = accounts.clone();
        bad[1] = Pubkey::new_unique();
        assert!(validate_kamino_init_instruction(
            &KLEND_INIT_OBLIGATION_DISC,
            &bad,
            vault,
            market,
            reserve
        )
        .is_err());
    }

    fn window_inputs() -> ([u64; 24], Vec<u64>, Vec<u64>) {
        (
            [0; 24],
            vec![0; 24 * MAX_TOKEN_CAPS],
            vec![0; 24 * MAX_MINT_PAIRS],
        )
    }

    #[test]
    fn rolling_window_after_seven_days_allows_only_one_full_cap_per_hour() {
        let (mut sol, mut token, mut swap) = window_inputs();
        let start = 24i64;
        let ws = spend_window_at(
            start,
            start,
            &mut sol,
            &mut token,
            &mut swap,
            10,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        assert_eq!(ws, start);
        let later = start + 24 * 7;
        let ws = spend_window_at(
            later,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            10,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        assert_eq!(ws, later - 23);
        assert!(spend_window_at(
            later,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            1,
            10,
            10,
            WindowKind::Sol,
        )
        .is_err());
    }

    #[test]
    fn rolling_window_counts_a_normal_24h_window() {
        let (mut sol, mut token, mut swap) = window_inputs();
        let mut ws = 100;
        ws = spend_window_at(
            100,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            6,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        ws = spend_window_at(
            110,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            4,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        assert!(spend_window_at(
            110,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            1,
            10,
            10,
            WindowKind::Sol
        )
        .is_err());
    }

    #[test]
    fn rolling_window_expires_exactly_the_h_minus_24_bucket() {
        let (mut sol, mut token, mut swap) = window_inputs();
        let mut ws = 100;
        ws = spend_window_at(
            100,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            6,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        ws = spend_window_at(
            110,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            4,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        assert!(spend_window_at(
            123,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            7,
            10,
            10,
            WindowKind::Sol
        )
        .is_err());
        ws = spend_window_at(
            124,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            6,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        assert!(spend_window_at(
            124,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            1,
            10,
            10,
            WindowKind::Sol
        )
        .is_err());
    }

    #[test]
    fn rolling_window_elapsed_under_24_clears_nothing() {
        let (mut sol, mut token, mut swap) = window_inputs();
        let ws = spend_window_at(
            100,
            100,
            &mut sol,
            &mut token,
            &mut swap,
            10,
            10,
            10,
            WindowKind::Sol,
        )
        .unwrap();
        assert!(spend_window_at(
            123,
            ws,
            &mut sol,
            &mut token,
            &mut swap,
            1,
            10,
            10,
            WindowKind::Sol
        )
        .is_err());
    }

    #[test]
    fn decimal_scaled_floor_handles_jlp_to_flip_scaling() {
        // JLP has 6 decimals and FLiP 9: one JLP base unit is 1e3 FLiP base
        // units before the deviation discount.
        assert_eq!(
            decimal_scaled_floor(1_000_000, 6, 9, 50).unwrap(),
            995_000_000
        );
        assert_eq!(
            decimal_scaled_floor(1_000_000_000, 9, 6, 50).unwrap(),
            995_000
        );
        assert!(decimal_scaled_floor(1, 6, 9, 10_001).is_err());
    }

    #[test]
    fn share_scaling_is_decimal_aware_and_bounded() {
        assert_eq!(scaled_share_amount(2_000_000, 6, 9).unwrap(), 2_000_000_000);
        assert_eq!(scaled_share_amount(7, 9, 9).unwrap(), 7);
        assert!(scaled_share_amount(1, 9, 6).is_err());
        assert!(scaled_share_amount(1, 0, 10).is_err());
    }

    fn t22_mint_with_extensions(extensions: &[(u16, Vec<u8>)]) -> Vec<u8> {
        let mut data = vec![0u8; 166];
        data[45] = 1;
        data[165] = 1;
        for (kind, body) in extensions {
            data.extend_from_slice(&kind.to_le_bytes());
            data.extend_from_slice(&(body.len() as u16).to_le_bytes());
            data.extend_from_slice(body);
        }
        data
    }

    #[test]
    fn token_2022_extension_scanner_accepts_flip_like_mints() {
        let metadataish = vec![1u8; 20];
        let mint = t22_mint_with_extensions(&[(19, metadataish.clone()), (20, metadataish)]);
        assert!(!mint_has_forbidden_extensions(&mint, true));
    }

    #[test]
    fn token_2022_extension_scanner_rejects_control_extensions() {
        let delegate = t22_mint_with_extensions(&[(12, vec![1u8; 32])]);
        assert!(mint_has_forbidden_extensions(&delegate, false));
        let non_transferable = t22_mint_with_extensions(&[(9, vec![])]);
        assert!(mint_has_forbidden_extensions(&non_transferable, false));
        let default_state = t22_mint_with_extensions(&[(6, vec![2])]);
        assert!(mint_has_forbidden_extensions(&default_state, false));

        let mut hook_body = vec![0u8; 64];
        hook_body[32] = 1;
        let hook = t22_mint_with_extensions(&[(14, hook_body)]);
        assert!(mint_has_forbidden_extensions(&hook, false));

        let zero_hook = t22_mint_with_extensions(&[(14, vec![0u8; 64])]);
        assert!(!mint_has_forbidden_extensions(&zero_hook, false));

        let fee = t22_mint_with_extensions(&[(1, vec![0u8; 8])]);
        assert!(mint_has_forbidden_extensions(&fee, true));
        assert!(!mint_has_forbidden_extensions(&fee, false));
    }

    #[test]
    fn exact_outflow_and_tolerated_inflow_helpers() {
        assert!(check_exact_outflow(100, 90, 10, StrategyError::BadSwapFlow).is_ok());
        assert!(check_exact_outflow(100, 89, 10, StrategyError::BadSwapFlow).is_err());
        assert!(check_exact_outflow(100, 110, 10, StrategyError::BadSwapFlow).is_err());
        assert!(check_inflow(100, 190, 100, StrategyError::BadSwapOut).is_ok());
        assert!(check_inflow(100, 189, 100, StrategyError::BadSwapOut).is_err());
        assert!(check_inflow(100, 99, 100, StrategyError::BadSwapOut).is_err());
    }

    #[test]
    #[allow(clippy::assertions_on_constants)]
    fn space_layout_bounds() {
        assert!(StrategyState::SPACE <= 10_240);
        assert_eq!(MemberDeposit::SPACE, 8 + 32 + 1 + 8 + 32 + 32 + 8 + 1);
    }
}
