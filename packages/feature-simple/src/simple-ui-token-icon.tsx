import { useGetTokenMetadataJupiter } from '@workspace/solana-client-react/use-get-token-metadata-jupiter'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'

// Token logo resolved from Jupiter metadata by mint — same source v1 used.
// Falls back to a neutral tile with the first letter when the mint has no
// metadata (or no mint at all, e.g. fiat ledger entries).
export function SimpleUiTokenIcon({ mint, symbol }: { mint?: null | string; symbol: string }) {
  const mints = useMemo(() => (mint ? [mint] : []), [mint])
  const metadata = useGetTokenMetadataJupiter(mints)
  const icon = metadata.data?.[0]?.icon
  const [broken, setBroken] = useState(false)

  if (icon && !broken) {
    return (
      <img
        alt=""
        className="h-11 w-11 shrink-0 rounded-full bg-muted object-cover"
        onError={() => setBroken(true)}
        src={icon}
      />
    )
  }
  return (
    <div
      className={cn(
        'flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground',
      )}
    >
      {symbol.slice(0, 1)}
    </div>
  )
}
