// Jupiter Lend vault risk parameters — live reads used for execution
// clamping: minimum non-zero debt, available borrow liquidity, and the
// authoritative liquidation threshold. Never hardcode these: the venue can
// reconfigure risk parameters at any time.
const JUP_LEND_API = () => process.env['JUPITER_LEND_API'] ?? 'https://api.jup.ag/lend/v1'
const FETCH_MS = 20_000

function jupHeaders(): Record<string, string> {
  const key = process.env['JUPITER_API_KEY']
  return key ? { 'x-api-key': key } : {}
}

export interface VaultParams {
  vaultId: number
  supplySymbol: string
  borrowSymbol: string
  // Max LTV (collateralFactor) and liquidation threshold as fractions — the
  // indexer reports them per-mille-ish (800 = 80%), normalized here.
  collateralFactor: number
  liquidationThreshold: number
  // Available borrow liquidity in debt-token base units — a borrow larger
  // than this cannot land.
  borrowableRaw: bigint
  // Smallest non-zero debt the position may hold, debt-token base units.
  minimumBorrowRaw: bigint
  borrowDecimals: number
}

interface IndexerVault {
  id?: number
  vaultId?: number
  supplyToken?: { symbol?: string }
  borrowToken?: { symbol?: string; decimals?: number }
  collateralFactor?: number
  liquidationThreshold?: number
  borrowable?: number | string
  minimumBorrowing?: number | string
}

export async function fetchVaultParams(vaultId: number): Promise<VaultParams | null> {
  const res = await fetch(`${JUP_LEND_API()}/borrow/vaults`, {
    headers: jupHeaders(),
    signal: AbortSignal.timeout(FETCH_MS),
  })
  if (!res.ok) throw new Error(`jupiter lend vaults → HTTP ${res.status}`)
  const data = (await res.json()) as unknown
  const list: IndexerVault[] = Array.isArray(data)
    ? (data as IndexerVault[])
    : (((data as { vaults?: IndexerVault[]; data?: IndexerVault[] })?.vaults ??
        (data as { data?: IndexerVault[] })?.data ??
        []) as IndexerVault[])

  const vault = list.find((entry) => Number(entry.id ?? entry.vaultId) === vaultId)
  if (!vault) return null
  return {
    borrowableRaw: BigInt(Math.trunc(Number(vault.borrowable ?? 0))),
    borrowDecimals: Number(vault.borrowToken?.decimals ?? 6),
    borrowSymbol: String(vault.borrowToken?.symbol ?? ''),
    collateralFactor: Number(vault.collateralFactor ?? 0) / 1000,
    liquidationThreshold: Number(vault.liquidationThreshold ?? 0) / 1000,
    minimumBorrowRaw: BigInt(Math.trunc(Number(vault.minimumBorrowing ?? 0))),
    supplySymbol: String(vault.supplyToken?.symbol ?? ''),
    vaultId,
  }
}
