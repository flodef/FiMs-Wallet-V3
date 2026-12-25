<!-- cspell:ignore conciergerie -->
# January 1st checklist — Neon quota reset

The `fims-wallet` Neon project was suspended on 2026-12-17 (free compute
quota exhausted by 5-minute crons that prevented auto-suspend). Quota resets
on **January 1st, 2027**. Until then the app runs in read-only rescue mode
(`/fims/health` reports degraded). Run this list as soon as the DB answers:

## 1. Ledger resync v1 → v3

During the outage v1 was the only write-capable wallet — every operation
entered there must be replayed:

⬜ `cd apps/api && bun --env-file=.env scripts/resync-v1.ts` (dry-run — read the diff)
⬜ `bun --env-file=.env scripts/resync-v1.ts --apply`
⬜ Review any "unmapped" rows (create the v3 member first, then rerun)

## 2. Meetings audio restoration

⬜ `bun --env-file=.env scripts/restore-meetings-audio.ts` (dry-run — read the plan)
⬜ `bun --env-file=.env scripts/restore-meetings-audio.ts --apply`
⬜ Play one meeting in the UI (Meetings tab)

## 3. Post-reset verification

⬜ `curl https://wallet-v3.fims.fi/api/fims/health` → `{"degraded":false}`
⬜ Real wallet sign-in (sessions become DB-backed again; stateless `dg1.` tokens stay valid until expiry — 8 days max)
⬜ cron-job.org jobs still **hourly and aligned** (keeper minute 6, monitor minute 8) — NEVER go back to 5 minutes or the quota dies again around January 10th
⬜ Watch Neon CUh consumption for the first days (~15 CUh/month expected with the hourly cadence; free quota ~191.9)
⬜ Test one write (e.g. profile edit) to confirm read-only mode is over

## 4. Address book « jupiter » type

The beginner profile can save a Jupiter entry in the withdrawal address book.
The enum value ships in `apps/api/drizzle/0021_address_book_jupiter.sql` but
cannot be applied while the DB is down:

⬜ `cd apps/api && bun --env-file=.env drizzle-kit migrate` (or apply the SQL manually)
⬜ Verify: `SELECT unnest(enum_range(NULL::address_book_type));` includes `jupiter`
⬜ Test one address-book write with type `jupiter` in the profile UI

## 5. Avatar support (member profile photos)

The beginner profile displays initial-based avatars today. Full support
(gravatar by email + photo upload with crop, ported from job-conciergerie)
needs schema work first:

⬜ Migration: `users.email` (text, nullable, unique-where-present) + `users.avatar` (text, nullable — object key in the media bucket or external URL)
⬜ Apply + verify on the Neon DB, expose both fields through the users endpoints (self-editable like `isPublic`)
⬜ Port the crop modal from job-conciergerie (`app/components/` — avatar upload with crop) into the simple profile, signed-upload through the existing Supabase media pipeline

## 6. v1 → v3 cutover (release originally planned for January 1st)

⬜ Follow the DNS runbook in the FiMs-Wallet repo (`docs/` — fims.fi cutover)
⬜ v1 must receive no new entries after the resync — freeze or redirect it

## Reminders

- `suspend_timeout` CANNOT be changed on the Neon free plan — protection is cron cadence, not Neon config.
- The 11 archived meeting audios also exist on mega.nz (cold backup) — do not delete them from the bucket; the script moves them under `archive/`.
- If urgent operations happen during the holidays: enter them in v1 (its DB is alive), the resync will catch up.
