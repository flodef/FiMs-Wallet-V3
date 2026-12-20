// Read-only position discovery for the leveraged loop — pure HTTP against the
// Jupiter Lend and Kamino indexers, no chain decoding. Ported from the
// Dashboard's production machinery (FiMs/Dashboard/src/lib/rebalance/live.ts)
// with the owner parameterized: positions belong to the custodial wallet.
//
// These reads cost nothing but RPC/indexer quota — no Neon. That is what
// makes the 5-minute health monitor economically viable.
import { LEVERAGED_PRODUCTS, type LeveragedProduct, leverageKaminoConfigured, leverageKaminoVenue } from './config.js'

const JUP_LEND_API = () => process.env['JUPITER_LEND_API'] ?? 'https://api.jup.ag/lend/v1'
const KAMINO_API = 'https://api.kamino.finance'
const FETCH_MS = 20_000

function jupHeaders(): Record<string, string> {
  const key = process.env['JUPITER_API_KEY']
  return key ? { 'x-api-key': key } : {}
}

export interface LendPositionSnapshot {
  product: LeveragedProduct
  vaultId: number
  positionId: number
  // Supply amount in collateral token units (JLP/JupSOL).
  supplyUnits: number
  collateralDecimals: number
  // Collateral value in USD as priced by the indexer.
  collateralUsd: number
  // Debt in debt-token units (USDC), its USD value, and the unit price.
  debtUnits: number
  debtUsd: number
  debtPriceUsd: number
  debtMint: string
  debtSymbol: string
  debtDecimals: number
  // Live vault risk parameters — never assumed, always read.
  liquidationThreshold: number
}

interface IndexerPosition {
  vault?: {
    supplyToken?: { symbol?: string; decimals?: number; price?: number; address?: string }
    borrowToken?: { symbol?: string; decimals?: number; price?: number; address?: string }
    liquidationThreshold?: number
    id?: number
    vaultId?: number
  }
  vaultId?: number
  id?: number
  positionId?: number
  supply?: number
  borrow?: number
}

// All leveraged positions owned by `owner` on Jupiter Lend, keyed to their
// product by the collateral symbol. Positions whose collateral is not a
// product collateral, or without stable debt, are not loop positions and are
// skipped — but positions with zero debt ARE kept: a fully repaid position
// still holds member backing.
export async function fetchLendPositions(owner: string): Promise<LendPositionSnapshot[]> {
  const res = await fetch(`${JUP_LEND_API()}/borrow/positions?users=${owner}`, {
    headers: jupHeaders(),
    signal: AbortSignal.timeout(FETCH_MS),
  })
  if (!res.ok) throw new Error(`jupiter lend positions → HTTP ${res.status}`)
  const data = (await res.json()) as unknown
  const list: IndexerPosition[] = Array.isArray(data)
    ? (data as IndexerPosition[])
    : (((data as { positions?: IndexerPosition[]; data?: IndexerPosition[] })?.positions ??
        (data as { data?: IndexerPosition[] })?.data ??
        []) as IndexerPosition[])

  const out: LendPositionSnapshot[] = []
  for (const pos of list) {
    const vault = pos.vault ?? {}
    const supply = vault.supplyToken ?? {}
    const borrow = vault.borrowToken ?? {}
    const symbol = String(supply.symbol ?? '')

    const entry = (
      Object.entries(LEVERAGED_PRODUCTS) as [LeveragedProduct, (typeof LEVERAGED_PRODUCTS)[LeveragedProduct]][]
    ).find(([, config]) => config.lendSupplySymbol === symbol && config.debtMint === String(borrow.address ?? ''))
    if (!entry) continue
    const [product, config] = entry

    const vaultId = Number(pos.vaultId ?? vault.id ?? vault.vaultId)
    const positionId = Number(pos.id ?? pos.positionId)
    if (!Number.isFinite(vaultId) || !Number.isFinite(positionId)) continue

    const supplyUnits = Number(pos.supply ?? 0) / 10 ** Number(supply.decimals ?? config.collateralDecimals)
    if (!(supplyUnits > 0)) continue
    const collateralUsd = supplyUnits * Number(supply.price ?? 0)
    const debtUnits = Number(pos.borrow ?? 0) / 10 ** Number(borrow.decimals ?? 6)
    const debtUsd = debtUnits * Number(borrow.price ?? 1)

    out.push({
      collateralDecimals: Number(supply.decimals ?? config.collateralDecimals),
      collateralUsd,
      debtDecimals: Number(borrow.decimals ?? 6),
      debtMint: String(borrow.address ?? ''),
      debtPriceUsd: Number(borrow.price ?? 1),
      debtSymbol: String(borrow.symbol ?? ''),
      debtUnits,
      debtUsd,
      liquidationThreshold: Number(vault.liquidationThreshold ?? 0) / 1000,
      positionId,
      product,
      supplyUnits,
      vaultId,
    })
  }
  return out
}

// USDG deposit of `owner` in the Kamino market, in units — the free stable
// leg shared by both products. Attribution per product is ledger-tracked;
// this read is the on-chain total the allocations must reconcile against.
export async function fetchKaminoUsdg(owner: string): Promise<{ amountUnits: number; reserve: string | null }> {
  if (!leverageKaminoConfigured()) return { amountUnits: 0, reserve: null }
  const venue = leverageKaminoVenue()
  const [oblRes, resRes] = await Promise.all([
    fetch(`${KAMINO_API}/kamino-market/${venue.market}/users/${owner}/obligations`, {
      signal: AbortSignal.timeout(FETCH_MS),
    }),
    fetch(`${KAMINO_API}/kamino-market/${venue.market}/reserves/metrics`, {
      signal: AbortSignal.timeout(FETCH_MS),
    }),
  ])
  if (!oblRes.ok || !resRes.ok) throw new Error(`kamino → HTTP ${oblRes.status}/${resRes.status}`)

  interface ReserveMetric {
    reserve?: string
    liquidityToken?: string
  }
  interface Obligation {
    state?: { deposits?: { depositReserve?: string; depositedAmount?: number }[] }
  }

  const obligations = (await oblRes.json()) as unknown
  const reserves = ((await resRes.json()) ?? []) as ReserveMetric[]
  const byAddr: Record<string, ReserveMetric> = {}
  for (const reserve of reserves) {
    if (reserve.reserve) byAddr[reserve.reserve] = reserve
  }

  let best: { reserve: string; raw: number } | null = null
  const list = Array.isArray(obligations) ? (obligations as Obligation[]) : []
  for (const obligation of list) {
    for (const deposit of obligation?.state?.deposits ?? []) {
      if (!deposit.depositReserve || deposit.depositReserve.startsWith('11111111')) continue
      if (deposit.depositReserve !== venue.reserve) continue
      const reserve = byAddr[deposit.depositReserve]
      if (!reserve || String(reserve.liquidityToken ?? '').toUpperCase() !== 'USDG') continue
      const raw = Number(deposit.depositedAmount || 0)
      if (raw > (best?.raw ?? 0)) best = { raw, reserve: deposit.depositReserve }
    }
  }
  // USDG uses 6 decimals — the reserve metrics endpoint does not carry the
  // decimals and the token is fixed-protocol, so this is a constant, not a guess.
  return { amountUnits: (best?.raw ?? 0) / 1e6, reserve: best?.reserve ?? null }
}
