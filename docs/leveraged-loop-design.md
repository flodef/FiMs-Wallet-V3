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
| Positions levier (collatéral JLP/JupSOL, dette USDT, dépôt USDG Kamino) | comptes au nom de la clé custodiale | la clé custodiale uniquement — jamais le membre |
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

## Les deux boucles (ségrégation par produit)

- **FSOL** : collatéral JupSOL sur Jupiter Lend → borrow USDT → swap USDG → dépôt Kamino.
- **FLiP** : collatéral JLP sur Jupiter Lend → borrow USDT → swap USDG → dépôt Kamino.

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
⬜ Déposit/redeem members : extension produits wrapped + carve tontine au redeem
⬜ Keeper deleverage automatique + heartbeat + watchdog externe
⬜ Harvest sweep + transparence backing-status
⬜ Séparation clé mint / clé positions
✅ Vérification on-chain : FSOL = wallet perso admin (SPL legacy), FLiP = vanity FiMsy… (T22) — migration des authorities = étape ops signée par le user, à faire avant le go-live
✅ Exécuteur keeper : transactions complètes par step pré-construites par les providers (pattern Dashboard éprouvé), chaque tx passant par assertCustodySimulation avant envoi ; ExactIn partout (jamais ExactOut), repay résiduel absorbé par la passe suivante
⬜ Ops CRITIQUE : CUSTODIAL_KEYPAIR (et FIMS_EURO_MINT/FIMS_USD_MINT) ABSENTS des env Vercel prod — constaté au smoke test keeper-run 2026-12-21 (erreur "CUSTODIAL_KEYPAIR is not configured" en runtime). Restauration d'env incomplète après la remigration Railway→Vercel. Sans elles aucune opération custodiale ne tourne. La clé est aux mains du user (autorité de mint des produits wrapped) — restauration = étape ops signée par le user.
✅ Smoke test shadow validé en lecture mainnet (wallet Dashboard, positions réelles) : chaîne lecture→décision→plan correcte — position JLP vault 50 à LTV 63.7% correctement détectée au-dessus du trigger 60% avec plan repay séquencé (withdraw 16.3k USDG → swap ExactIn → repay ~16.1k USD), position JupSOL vault 52 correctement "within band"
⬜ Ops : ajouter JUPITER_API_KEY aux env Vercel du wallet — la clé dans pass fims/jupiter-api-key semble PÉRIMÉE (403 au 2026-12-20), en regénérer une sur le portal Jupiter ou copier celle du Dashboard
⬜ Comptabilité d'attribution : la pool USDG Kamino est PARTAGÉE avec le backing fims-usd — le harvest floor doit soustraire la part fims-usd (tables ledger post-restauration DB)
⬜ Tests end-to-end (bloqués par la restauration DB au 1er janvier pour la partie ledger)
