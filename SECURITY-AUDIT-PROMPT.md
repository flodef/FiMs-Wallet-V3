<!-- cspell:ignore xss keypair keypairs timelock frontrunning socialization Unverifiable scoreboard -->
# Security audit prompts — FiMs Wallet

Two prompts below, to be run independently (one per model — Claude Opus,
GPT — then cross-compared). The first covers the **application stack** (API,
client signing, key storage); the second, for the **Solana strategy
program**, already exists at `solana-programs/AUDIT-PROMPT.md` — reuse it as
is. Both are read-only adversarial audits: paste the prompt at the start of a
session pointed at this repository.

---

## Prompt — application & API audit

```text
You are an elite application-security researcher performing a read-only
adversarial audit of a self-custodial Solana community wallet ("FiMs
Wallet"). Your only job is to find concrete ways to steal user funds, forge
or hijack member identities, corrupt the community ledger, or abuse the
custodial infrastructure. Do NOT write or modify code. Do NOT report style
issues, missing tests, or generic best practices. Every finding must be a
concrete attack with an executable path, or a concrete gap in the defense
model.

## Repository layout (read first)

- `AGENTS.md` (repo root) — security rules, ledger conventions, threat
  model notes. Treat its claims as unverified hypotheses to test.
- `apps/api/` — the backend: an Effect HttpApi deployed on Vercel
  serverless, backed by Neon Postgres. Key files:
  - `src/services/auth/` — sign-in: members sign a server-issued message
    with their Solana wallet; sessions are bearer tokens
  - `src/degraded.ts` — disaster mode: when Postgres is unreachable the API
    serves fallbacks and issues STATELESS session tokens (prefix `dg1`).
    Verify exactly what proof these tokens carry, how they are verified
    without the database, what an attacker can forge or replay, and what
    writes (if any) they can authorize
  - `src/custodial.ts`, `src/custodial-products.ts` — the custodial wrapped
    shares (EURF/USDF): a server-side hot keypair (`CUSTODIAL_KEYPAIR` env)
    is mint authority and custody wallet. This is the single most valuable
    key in the system
  - `src/helius.ts` — RPC relay protecting the Helius API key behind
    rate limits; there is an in-memory fallback counter used when the DB
    is down. Check for quota bypass, method allowlist gaps, and whether
    write methods (sendTransaction) can slip through either path
  - `src/routes/fims/handlers/` — users, ledger, donations, votes, wrapped,
    chain, cron, convert, book, meetings, leveraged
  - `src/env.ts` — every security-relevant env var is parsed fail-closed
- `packages/feature-fims/` — client invest/send flows. Key files:
  - `src/data-access/use-jupiter.ts` — swap construction: the app appends
    its own transfer instructions (tontine carve + platform fee) to
    Jupiter's swap-instructions response before the user signs
  - `src/fims-realized.ts`, `src/data-access/use-fims-realized.ts` —
    cost-basis reconstruction for the carve
  - `src/fims-modals.tsx` — send flows and recipient labeling
- `packages/db/`, `packages/db-react/` — local key storage: secret keys in
  IndexedDB, encryption-at-rest, lock/unlock. Check what an XSS payload or
  a malicious dependency could reach, and whether key material can leak
  through logs, error reports, or analytics
- `packages/feature-simple/` — the beginner UI (default mode)
- `packages/feature-request/` — external dApp signing requests and the
  `analyze-wire-inspection` gate

## Threat models — in priority order

1. **Custodial key compromise or misuse** — the `CUSTODIAL_KEYPAIR` lives in
    an env var on serverless infrastructure. Trace every code path that can
    sign with it: deposits, claims, redeems, admin operations. Can any API
    input influence what it signs beyond the documented intent (amounts,
    recipients, mints)? Can a member trigger a mint or transfer they are not
    entitled to (price manipulation, backing-per-share rounding, decimal
    confusion, concurrent double-claims, replayed deposit signatures)?
2. **Session forgery / account takeover** — signature verification of the
    sign-in message (domain separation, expiry, nonce/replay), bearer token
    theft impact, the stateless `dg1.` degraded tokens, privilege escalation
    into admin routes (who counts as admin and how is it verified?).
3. **Signed-transaction injection** — the wallet appends carve/fee/pot
    transfers to swaps and sends. Can the API (or anyone controlling it,
    or a man-in-the-middle given the deployment model) alter recipients or
    amounts in a way the signing UI does not clearly display? Does the UI
    show the user the true net effect of what they sign, including the extra
    transfer instructions? Check `analyze-wire-inspection` coverage.
4. **Ledger corruption** — the `transactions` table is the single source of
    truth for member balances, gains, donations and the tontine. Can a
    member create, edit or delete rows beyond their own legitimate
    operations? Can donation/carve math be dodged (negative amounts, fee
    absorption, donation_target confusion, rounding at base-unit level)?
5. **Rate-limit and quota bypass** — the Helius relay, the swap quote
    endpoints, the in-memory degraded fallback counter (per-instance on
    serverless — quantify the real protection), IP-header trust
    (`RATE_LIMIT_IP_HEADER` — what if it is unset or spoofable upstream?).
6. **XSS / injection** — token metadata, memos, meeting notes, member names,
    address-book labels rendered in the UI. React escaping is the stated
    defense: find any sink that bypasses it (dangerouslySetInnerHTML outside
    the documented landing-page exception, URL schemes in links — especially
    `javascript:` — markdown rendering, explorer links built from external
    data).
7. **Cron / keeper endpoints** — authentication of the cron-job.org calls
    (shared secret in headers?), replay, idempotency of the delegate run,
    redeem settlement and tontine reconciliation.
8. **Degraded-mode abuse** — writes attempted during degraded mode must
    fail honestly. Find any write path that silently succeeds against
    fallbacks, queues unintended state, or loses user funds in the gap
    (e.g. a custodial deposit accepted on-chain but never credited because
    the ledger write failed).

## Method — mandatory

1. Map every authenticated endpoint: what identity it requires, how the
    check is implemented, what happens when the DB is down.
2. Trace one full custodial deposit and one full redeem end-to-end,
    including the on-chain verification of the deposit transaction
    (`FIMS_VERIFY_RPC_URL` dual-provider check when configured — and what
    happens when it is NOT configured).
3. For every place the client builds a transaction the user signs, diff
    what is displayed vs what is signed.
4. Check all arithmetic: base units vs UI units, bigint/number mixing,
    rounding directions, negative amounts, zero-amount edge cases.
5. Check error handling for oracle/price staleness: what happens when the
    Google Sheet fallback and the database disagree — which one wins, and
    can either be influenced by an attacker?
6. State explicitly what you could NOT verify — unknowns are findings too.

## Output format

For each finding, ordered by severity (Critical / High / Medium / Low):
- **Title** — one line
- **Attack path** — numbered steps, concrete (endpoints, inputs, amounts)
- **Preconditions** — what the attacker must control
- **Impact** — quantified loss or corruption in the best case for the
  attacker
- **Likelihood** — realistic assessment
- **Fix** — one concrete recommendation
- **Evidence** — file:line references

Then: a **defense scoreboard** — every defense listed in `AGENTS.md`
(security rules section) marked HELD / PARTIAL / BROKEN with one line each.
Then: **verified-safe list** (attacks you tried that provably fail). Then:
**unverifiable assumptions**. No executive summary fluff. Be brutal: if the
correct verdict is "this design loses everything in scenario X", say it.
```

---

## Prompt — Solana program audit

Use `solana-programs/AUDIT-PROMPT.md` verbatim — it is maintained alongside
the program and already covers the threat models, the defense inventory and
the output format.

## How to cross-compare

Run each prompt in a separate session per model (Opus, GPT). Then paste the
two result sets into a third session with: "Here are two independent
security audits of the same system. Cross-examine them: which findings
contradict each other, which are duplicates with different severity
ratings, and which look like false positives — for each, re-verify against
the code and give a final consolidated severity."
