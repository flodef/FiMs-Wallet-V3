# Leveraged-loop custody design — FSOL/FLiP

Status: design ratifié (2026-12-20), implémentation en cours.
Ce document est la source de vérité du design ; la checklist de progression est en bas.

## Pourquoi pas le smart contract

Le programme Anchor (`solana-programs/`, ~2000 lignes) est **archivé, pas supprimé** :
l'audit externe a trouvé de nombreuses erreurs, le coût audit/maintenance/upgrade est
hors de portée, et un système simple entièrement maîtrisé est en pratique plus sûr
qu'un système sophistiqué mal compris. Si un jour la TVL le justifie, l'option
« contrat audité » peut être réévaluée — le wrapper 1:1 est indifférent à
l'architecture de garde, la migration serait indolore pour les membres.

## Propriété des fonds (la matrice qui doit rester vraie)

| Quoi | Détenteur | Qui peut agir |
|---|---|---|
| Stables/tokens du membre | wallet du membre | le membre |
| Positions levier (collatéral JLP/JupSOL, dette USDC, dépôt USDG Kamino) | comptes au nom de la clé custodiale | la clé custodiale uniquement — jamais le membre |
| FSOL/FLiP | wallet du membre | le membre (actif au porteur) |
| Autorité de mint FSOL/FLiP | clé custodiale (séparée de la clé de positions à terme) | la garde |
| Profits harvestés | adresse opérateur configurable | l'opérateur |

Décision documentée : **pas de multisig pour la gestion des positions**. Seul le
propriétaire d'une obligation peut signer les opérations sensibles sur Kamino et
Jupiter Lend (pas de délégation close-only native) — un multisig exigerait M-sur-N
signatures humaines par deleverage, impossible dans une cascade de liquidation
(minutes). Le multisig garde un rôle possible de trésorerie/gouvernance, pas
d'opérations. La sécurité de la clé est traitée par : séparation des clés
(mint ≠ positions), simulation guard + allowlist (existants), monitoring des
mouvements custodiaux, et à terme clés non-exportables type Turnkey quand la TVL
le justifiera.

## Le flow membre (délibérément identique aux produits EURF/USDF)

- **Entrée** : le membre swap ses stables → JLP/JupSOL dans SON tx (machinerie
  Jupiter existante du wallet), puis dépose JLP/JupSOL vers la garde. Le système
  vérifie on-chain (double-RPC comme les dépôts wrapped existants) et mint
  FLiP/FSOL 1:1 en unités de sous-jacent. Le membre ne signe que ses propres txs —
  il ne signe rien qui touche aux positions.
- **La boucle de levier est une décision d'inventaire côté garde**, exécutée par
  le keeper de façon asynchrone — elle n'est PAS dans le chemin du membre. C'est
  la différence centrale avec le design « tx atomique co-signée » évoqué puis
  écarté : trop d'instructions pour une seule tx (swap × 2 + operate + kamino +
  mint ne rentre pas dans 1232 bytes), et l'atomicité partielle n'apporte rien
  puisque la garde est de toute façon trusted pour l'inventaire.
- **Sortie** : redeem comme les produits existants — le membre renvoie ses
  FSOL/FLiP, ils sont burn, il reçoit JLP/JupSOL 1:1 depuis le float ou via
  unwind, avec file `awaiting_liquidity` quand la liquidité manque. Le carve
  tontine de 10% du gain réalisé s'applique comme toute opération sortante
  (`computeFimsRealizedCarve`, en nature sur le mint envoyé).

## Pivot produits stables : fin des mints customs EURF/USDF (décision user 2026-12-21)

Les produits stables n'utilisent **plus de tokens wrappés custodiaux** — les membres
détiennent directement les tokens de dépôt standards des protocoles :

- **jlEURC** (`GcV9tEj62VncGithz4o4N9x6HWXARxuRgEAYk9zahNA8`) — dépôt EURC sur Jupiter Lend, remplace EURF
- **jlUSDG** (`9fvHrYNw1A8Evpcj7X2yy4k4fT7nNHcA9L6UsamNHAif`) — dépôt USDG sur Jupiter Lend, remplace USDF

Faits vérifiés on-chain au 2026-12-21 :

- L'agrégateur Jupiter route les swaps EURC→jlEURC et USDG→jlUSDG via la venue
  « Jupiter Lend Earn » avec **price impact 0** — l'aller-retour 100 EURC → jlEURC
  → EURC rend 100.000002 EURC. Entrée et sortie = swaps ordinaires dans le wallet.
- Jupiter price API couvre les deux tokens (jlEURC $1.124, jlUSDG $1.086 — le
  yield s'accumule dans le prix), liquidité $3-4M chacun, au-dessus du floor du
  price-sync.
- Conséquence clé : **la machinerie carve tontine 10% + frais opératoires
  s'applique automatiquement** — elle est générique à tous les mints et ride déjà
  sur chaque swap/transfert du wallet (`computeFimsRealizedCarve`, cost basis
  reconstruit on-chain peu importe où l'entrée a eu lieu). Zéro code custodial.

Ce que ça élimine : clé custodiale de mint EURF/USDF, backing verification,
double-RPC deposit checking, invariant de backing, migration d'authorities — tout
ce qui devait être restauré dans Vercel. Le code wrapped (`custodial.ts` endpoints
deposit/redeem/backing) devient dormant — la machinerie guard/signer est réutilisée
par l'exécuteur levier, les endpoints produits wrapped sont candidats à suppression.

Le trade-off honnête : le carve n'est plus enforceable custodialement — un membre
qui sortirait ses jl-tokens hors du wallet échapperait au carve. C'est la même
limite honnêteté que tout enforcement client-side, et le cost basis on-chain
rattrape les entrées hors-wallet dès que la sortie passe par le wallet. Accepté
par le user au prix de la simplicité.

Reste à faire côté produits stables : insérer jlEURC/jlUSDG dans la table `tokens`
(post-restauration DB) pour le price-sync, vérifier l'affichage wallet.

## FUSD — le share token USD custodial (décision user 2026-12-22, suite du pivot)

Le pivot ci-dessus reste vrai pour l'EUR (jlEURC non-custodial, live dans le tab
Épargne). Mais pour l'USDG, le rendement Kamino (~12,5% vs ~3,5% Jupiter Lend)
impose une obligation — les kTokens ne rentrent jamais dans le wallet du membre,
donc position invisible, cost basis impossible depuis les transfers on-chain,
carve in-kind impossible, yield échappant au carve par la base par des stables.
**Seule la voie custodiale rend le carve exact** — c'est la raison d'être de FUSD.

Architecture (implémentée) :

- **FUSD = share token du pool de backing**. Le backing est placé dans l'obligation
  Kamino du wallet custodial (réserve USDG, env `FIMS_USD_YIELD_MARKET`/`FIMS_USD_YIELD_RESERVE`).
  Le taux de conversion n'est PAS un index opéré : c'est `backing-per-share` exact,
  calculé live à chaque requête depuis l'état de la chaîne —
  `(float + vault + position Kamino valorisée) / supply on-chain`. Bootstrap à
  exactement 1.0 (supply 0), structurellement monotone croissant (fees + yield
  accrue au pool) — une baisse = fuite ou perte, c'est ce que surveille le monitor.
- **`kamino-position.ts`** — lecture obligation-aware : `depositedAmount` (unités
  kToken) / `exchangeRate` (metrics Kamino) = backing USDG. Les dépôts sont filtrés
  par réserve, donc plusieurs systèmes peuvent partager la même obligation tant
  qu'ils utilisent des RÉSERVES DIFFÉRENTES (FUSD vs pool stable levier — NE
  JAMAIS les pointer sur la même réserve, l'attribution deviendrait impossible).
- **Conversion exacte des deux côtés** : mint = backing×(1−fee)/rate, redeem =
  units×rate×(1−fee). Pas de spread, pas d'arbitrage de lag — round-trip = double
  fee, par construction. Le circuit breaker rate-of-change et les caps 24h restent
  appliqués (borne de blast radius clé compromise).
- **Carve tontine exact, custodial** : le serveur calcule le cost basis depuis le
  ledger (règles client-identiques), prélève 10% du gain en unités produit dans la
  tx de settlement (burn net + carve → tontine + backing → membre). Le carve reste
  dans le système comme claims appartenant à la tontine — l'invariant de backing
  tient en permanence. Appliqué dans le handler live ET dans le keeper de file
  (`wrapped-reconcile`) — aucune voie de contournement. Convention ledger :
  `amount` = net burné, `donation_amount` = carve ON TOP, `donation_target='tontine'`.
- **Valorisation EUR** : `backingPerShare × prix USDG` — écrite dans `tokens.value`
  par `syncTokenPrices` (source `backing-rate`, pas de liquidity floor puisque le
  token n'est pas tradé). Le row tokens FUSD est display-only : les conversions
  n'en dépendent jamais, mais la fraîcheur de USDG (20 min) gate les conversions
  car la valorisation EUR du ledger doit être cohérente.
- **Monitor backing** : pour un produit computed-rate, comparer backing à
  supply×rate serait circulaire — l'invariant sans-état est la PARITÉ : backing ≥
  supply au pair. En dessous = unités en circulation que le backing ne peut honorer.

Ops avant activation : créer le mint (`bun apps/api/scripts/create-fims-mints.ts
--keypair <custodial.json> --rpc mainnet`), env `FIMS_USD_MINT` +
`FIMS_USD_YIELD=kamino` + market/reserve, row `tokens` FUSD, vérifier que la
réserve Kamino choisie n'est PAS celle du pool levier.

## Les deux boucles (ségrégation par produit)

- **FSOL** : collatéral JupSOL sur Jupiter Lend (vault 13) → borrow USDC → swap USDG → dépôt Kamino.
- **FLiP** : collatéral JLP sur Jupiter Lend (vault 8) → borrow USDC → swap USDG → dépôt Kamino.

Dette USDC et non USDT (décision user 2026-12-21) : liquidité d'emprunt bien plus profonde sur les vaults USDC (32M vs 3.4M borrowable au 2026-12-21), pas d'exposition USDT. Les positions sont matchées par collatéral **et** mint de dette — une position dans un autre vault (USDT, USDG, JupUSD…) n'est JAMAIS une position du loop et n'est pas touchée.

Positions séparées par vault (ségrégation native du côté borrow). Le dépôt Kamino
est mutualisé dans une obligation — l'attribution par produit est comptabilisée en
DB avec invariant de réconciliation : total on-chain == somme des allocations.
L'isolation du risque est la raison d'être des mints séparés : une cascade SOL ne
contamine pas le backing FLiP.

## Calibration LTV — validée par les données historiques

Mesures DefiLlama (prix horaires, inception JLP nov 2023 → déc 2026), pires chutes
pic-à-creux sur fenêtres glissantes :

| Fenêtre | JLP | SOL (proxy exact JupSOL) |
|---|---|---|
| 1h | -3,0% | -6,8% |
| 4h | -6,0% | -11,7% |
| 8h | -7,1% | -15,1% |
| 24h | -11,6% | -23,2% |
| 7j (clôtures) | -18,5% | -61% (FTX) |

Références Dashboard (positions propres de l'opérateur) : cibles JLP 0.65 / JupSOL 0.55,
seuils de liquidation réels lisibles par vault (`liquidationThreshold` dans l'API
positions — ne jamais deviner, toujours lire la valeur live).

Calibration retenue pour les fonds de membres (plus conservatrice que les positions
propres) :

- **Entrée/cible : LTV ≤ 0.50** (uniforme v1, différenciation possible plus tard)
- **Deleverage automatique à 0.60**, retour à 0.45-0.50 après action
- À 0.50, la liquidation (~0.75-0.80) exige une chute de -33% **sans aucune
  intervention** — au-delà du pire jour de l'histoire des deux actifs. Même un
  keeper mort 24h survit au pire scénario observé.
- Le monitoring 5 min donne une marge de 5-10 actions avant le danger (pire 1h
  observée : -3%/-7%).

## Keeper — les trois rôles

1. **Monitor** (toutes les ~5 min, lecture seule chain + prix, ZÉRO requête Neon) :
    calcule le LTV live de chaque position. Rien à faire la plupart du temps —
    coût = quelques RPC calls. Ne touche la DB que pour agir ou alerter.
2. **Deleverage** : LTV ≥ 0.60 → unwind partiel (withdraw USDG Kamino → swap USDT
    → repay) jusqu'à retour à la cible. Priority fees élevés en krach — une tx qui
    n'atterrit pas ne protège rien. Échec → alerte humaine immédiate.
3. **Inventory loop** : quand l'inventaire de collatéral croît (dépôts membres),
    déploie le levier vers la cible ; quand il décroît (redeems), désendette.
    C'est le même moteur que le deleverage, en régime normal.

Le spread peut devenir négatif (emprunt > prêt) — surveillé aussi : unwind complet
si le spread reste négatif durablement (concept « switch » du Dashboard).

## Watchdog du keeper (dead man's switch)

Le keeper écrit un heartbeat à chaque passe. Le monitor externe (cron-job.org,
indépendant de l'infra surveillée) alerte sur deux signaux indépendants :
heartbeat stale + LTV mesuré en lecture seule on-chain publiquement.

## Harvest — la jambe stable est libre

Le dépôt USDG Kamino n'est le collatéral de rien — il est retirable à tout moment
sans toucher au levier. Le spread s'accumule donc dans une jambe liquide :

```
harvestable = dépôts_stables − dette × (1 + marge_sécurité)
```

Sweep périodique de l'excédent vers l'adresse opérateur configurable, sans toucher
au backing 1:1 des membres. La marge couvre les retraits attendus + buffer.
Transparence : backing-status expose positions, backing et historique des harvests.

## Sécurité — réutilisation maximale de l'existant

- **Custody simulation guard** (existant) : toute tx composée par la garde est
  simulée, tous les comptes custody comparés pré/post — un débit non déclaré
  fail-closed.
- **Provider-instruction allowlist** (existante) : programme allowlist, jamais de
  System transfer, signature uniquement de la garde. À étendre : programme Jupiter
  Lend borrow + programme Kamino.
- **Double-RPC verification** des dépôts (existante, `FIMS_VERIFY_RPC_URL`).
- **Caps journaliers + price breaker** (existants) sur mint/redeem.
- **File de redemption** = coupe-circuit anti-drain en cas de mint pirate.
- **Invariant de réconciliation** : supply FSOL/FLiP vs backing mesuré — alerte
  rouge sur écart.
- Séparation des clés mint / positions dès que pratique.

## Réutilisation du Dashboard (référence : `FiMs/Dashboard/src/lib/rebalance/`)

La machinerie éprouvée en prod est portable quasi verbatim — tout est paramétré
par wallet, il suffit de substituer la clé custodiale :

- `fetchLendPositions` / `fetchKaminoUsdg` — lecture positions par owner
- `getOperateIx` (`@jup-ag/lend/borrow`) — dépôt/borrow/repay/withdraw en une ix
- Composition tx : probe-simulate → CU × 1.15, split à 1232 bytes, ALTs
- `buildPlan` — le sizing exact des repay/borrow vers cible
- Prix : JLP/JupSOL via les mêmes sources que le price-sync existant

## Progression

✅ Design ratifié (ownership, calibration, harvest, multisig écarté)
✅ Fondation : config produits FSOL/FLiP + lecture positions custodiales + santé/LTV (+ endpoint monitor /fims/leveraged/status, DB-free)
✅ Boucle d'inventaire : passe keeper complète lecture→décision→plan→exécution (execute.ts : operate-instructions Jupiter REST + swap /swap/v2 + simulation guard + signature custodiale, steps Kamino via yield-placement), endpoint POST /fims/leveraged/keeper-run — shadow par défaut, FIMS_LEVERAGE_EXECUTE=1 pour activer
✅ Redeem membre FSOL/FLiP : pipeline complet (redeem-core pur testé, settlement custodial burn+carve+collatéral en une tx, endpoint POST /fims/leveraged/redeem avec state machine wrapped_claims réutilisée, file awaiting_liquidity, settlement keeper lazy-keeper avec unwind proportionnel — carve tontine enforced custodialement au settlement, cost basis exact ledger, in-kind en unités produit vers la tontine). Entry (deposit/mint) volontairement PAS encore construit : les entrées exigent la boucle d'inventaire active — exit-first est le bon ordre de risque
✅ UI membre redeem FSOL/FLiP : carte positions levier dans la page membre (fims-ui-leveraged-redeem.tsx) — estimation carve exacte (basis ledger client), transfert vers custody + POST /fims/leveraged/redeem, états processing/queued (503 queued parsé via isQueuedRedeemError partagé). UI FUSD dans le tab Épargne (deposit+redeem, estimations carve-aware en EUR via tokens table)
⬜ Keeper deleverage automatique + heartbeat — NOTE: le settlement des redeems queued tourne dans lazy-keeper housekeeping (activity-driven + hourly cron floor, Neon-conscient), PAS dans le keeper-run DB-free
✅ Watchdog externe cron-job.org créé (2026-12-22, **désactivés** en attendant CUSTODIAL_KEYPAIR — les activer dans l'étape ops) : "FiMs Leveraged Keeper (prod)" jobId **9120495** (POST /api/fims/leveraged/keeper-run toutes les 5 min) + "FiMs Leveraged Monitor (prod)" jobId **9120496** (GET /api/fims/leveraged/status toutes les 5 min décalées de 2, alerte failure ON). Secret x-strategy-secret copié du job strategy existant. L'activation = enable + FIMS_LEVERAGE_EXECUTE=1 + FIMS_HARVEST_ADDRESS + venues Kamino
✅ Harvest sweep : leveraged/harvest.ts — planHarvestSweep pur testé (floor debt×(1+marge), auto-throttling par la marge, filtre poussière minActionUsd), executeHarvestSweep en deux txs isolées (withdraw Kamino via pipeline vérifié puis transfert SPL custody→FIMS_HARVEST_ADDRESS avec débit déclaré au guard). Intégré à la passe keeper après les actions positions, SKIP si une position a exécuté ce tour (lectures stale). Transparence : status expose harvestAddress + harvestableUsd — l'historique des harvests EST les transferts entrants de cette adresse, auditable on-chain sans DB. Report-only sans FIMS_HARVEST_ADDRESS
⬜ Séparation clé mint / clé positions
✅ Vérification on-chain : FSOL = wallet perso admin (SPL legacy), FLiP = vanity FiMsy… (T22) — migration des authorities = étape ops signée par le user, à faire avant le go-live
✅ Exécuteur keeper : transactions complètes par step pré-construites par les providers (pattern Dashboard éprouvé), chaque tx passant par assertCustodySimulation avant envoi ; ExactIn partout (jamais ExactOut), repay résiduel absorbé par la passe suivante
⬜ Ops CRITIQUE : clé custodiale ABSENTE des env Vercel prod — constaté au smoke test keeper-run 2026-12-21 (erreur "CUSTODIAL_KEYPAIR is not configured" en runtime). **Clarification 2026-12-22 : CUSTODIAL_KEYPAIR ≠ clé vanity FiMsy…** — ce sont deux clés distinctes. `FiMsyZhiBnpEvucssiCDXgiiK3kwUSmRxmr8keV3nJJF` (vérifié on-chain) est la mint authority de FLiP seulement — irremplaçable, nécessaire pour la migration d'authority. `CUSTODIAL_KEYPAIR` est la clé opérationnelle hot-wallet (garde + signature) — comme EURF/USDF ne sont jamais partis en prod et que les positions levier n'existent pas encore, **elle peut être régénérée si introuvable** sans rien perdre. Une seule clé custodiale sert alors : positions levier + mint FSOL/FLiP après migration + mint/garde FUSD.
✅ Smoke test shadow validé en lecture mainnet (wallet Dashboard, positions réelles) : chaîne lecture→décision→plan correcte — position JLP vault 50 à LTV 63.7% correctement détectée au-dessus du trigger 60% avec plan repay séquencé (withdraw 16.3k USDG → swap ExactIn → repay ~16.1k USD), position JupSOL vault 52 correctement "within band"
⬜ Ops : ajouter JUPITER_API_KEY aux env Vercel du wallet — la clé dans pass fims/jupiter-api-key semble PÉRIMÉE (403 au 2026-12-20), en regénérer une sur le portal Jupiter ou copier celle du Dashboard
⬜ Ops FUSD : (1) créer le mint T22 — `bun apps/api/scripts/create-fims-mints.ts --keypair <custodial.json> --rpc <mainnet>` (la clé DOIT être celle de CUSTODIAL_KEYPAIR) ; (2) env `FIMS_USD_MINT` + `FIMS_USD_YIELD=kamino` + `FIMS_USD_YIELD_MARKET` + `FIMS_USD_YIELD_RESERVE` (réserve distincte du pool levier — ex. `JBmLCoKqjdKSStK45onRqe6U6sxVgSpdXoeXe4h7NwJw` à 12,55% sur le marché OnRe `47tfyEG9SsdEnUm9cw5kY9BXngQGqu3LBoop9j5uTAv8`, celle qu'utilise déjà la trésorerie) ; (3) row `tokens` FUSD + vérifier row USDG présente et fraîche (la conversion gate sur sa fraîcheur 20 min) ; (4) UI dépôt/retrait FUSD côté client (tab Épargne)
✅ Séparation des venues Kamino ENFORCÉE dans le code (2026-12-22) : `leverageKaminoVenue()` fail-closed — FIMS_LEVERAGE_KAMINO_MARKET/RESERVE requis SANS fallback sur les envs FUSD, et throw si la paire (market, reserve) est identique à la venue FUSD. `fetchKaminoUsdg` filtre désormais la réserve configurée exacte (même marché possible, même réserve interdite). Reste ops : choisir les deux réserves au moment de l'activation
⬜ Tests end-to-end (bloqués par la restauration DB au 1er janvier pour la partie ledger)
