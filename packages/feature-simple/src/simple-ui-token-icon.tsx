import { useGetTokenMetadataJupiter } from '@workspace/solana-client-react/use-get-token-metadata-jupiter'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'

// v1 rule: the FiMs fund tokens carry their logos in the project's own repo —
// files exist for FiMs, FLiP, FSOL and Euro. That URL wins over Jupiter
// metadata (which does not know these mints anyway); anything else falls back
// to the metadata icon, then to a neutral tile with the first letter.
const FUND_LOGO_SYMBOLS = new Set(['FiMs', 'FLiP', 'FSOL', 'Euro'])
const fundLogoUrl = (symbol: string) => `https://raw.githubusercontent.com/flodef/FiMs-Token/main/${symbol}.png`

export function SimpleUiTokenIcon({
  className = 'h-11 w-11',
  icon,
  mint,
  symbol,
}: {
  className?: string
  icon?: null | string
  mint?: null | string
  symbol: string
}) {
  const mints = useMemo(() => (mint ? [mint] : []), [mint])
  const metadata = useGetTokenMetadataJupiter(mints)
  const candidates = useMemo(
    () =>
      [
        FUND_LOGO_SYMBOLS.has(symbol) ? fundLogoUrl(symbol) : null,
        icon ?? null,
        metadata.data?.[0]?.icon ?? null,
      ].filter((url): url is string => typeof url === 'string' && url.length > 0),
    [symbol, icon, metadata.data],
  )
  const [failedCount, setFailedCount] = useState(0)
  // A broken-URL count is tied to one symbol/mint set — reset it during
  // render when the identity changes rather than in an effect.
  const identity = `${symbol}|${mint ?? ''}|${icon ?? ''}`
  const [lastIdentity, setLastIdentity] = useState(identity)
  if (lastIdentity !== identity) {
    setLastIdentity(identity)
    setFailedCount(0)
  }

  const src = candidates[failedCount]
  if (src) {
    return (
      <img
        alt=""
        className={cn(className, 'shrink-0 rounded-full bg-muted object-cover')}
        key={src}
        onError={() => setFailedCount((count) => count + 1)}
        src={src}
      />
    )
  }
  return (
    <div
      className={cn(
        className,
        'flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground',
      )}
    >
      {symbol.slice(0, 1)}
    </div>
  )
}
