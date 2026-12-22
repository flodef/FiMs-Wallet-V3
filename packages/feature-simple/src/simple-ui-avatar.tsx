import { cn } from '@workspace/ui/lib/utils'
import { useState } from 'react'
import SparkMD5 from 'spark-md5'

const SIZES = {
  lg: 'h-14 w-14 text-lg',
  md: 'h-10 w-10 text-sm',
  xl: 'h-20 w-20 text-2xl',
} as const

// Gravatar convention: lowercase-trimmed MD5 hex. `d=404` makes a missing
// profile answer 404, which the <img> onError converts into the initials
// fallback — no existence pre-check needed.
export function gravatarUrl(email: null | string | undefined, size = 160): string | undefined {
  const normalized = email?.trim().toLowerCase()
  return normalized ? `https://www.gravatar.com/avatar/${SparkMD5.hash(normalized)}?s=${size}&d=404` : undefined
}

// Deterministic pleasant hue per name — stable across renders and devices.
function seedHue(seed: string): number {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
  return Math.abs(h) % 360
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  const first = parts[0] ?? '?'
  const last = parts[parts.length - 1] ?? ''
  return (parts.length > 1 ? (first[0] ?? '') + (last[0] ?? '') : name.slice(0, 2)).toUpperCase()
}

/**
 * Member avatar: uploaded photo when it exists, else the Gravatar of the
 * member email, else a deterministic-gradient initials tile. Email/photo are
 * not in the member schema yet (January migration) — the component already
 * handles them so the display upgrades itself when they land.
 */
export function SimpleUiAvatar({
  className,
  email,
  name,
  photoUrl,
  size = 'md',
}: {
  className?: string
  email?: null | string
  name: string
  photoUrl?: null | string
  size?: keyof typeof SIZES
}) {
  const [brokenSrc, setBrokenSrc] = useState<null | string>(null)
  const src = photoUrl ?? gravatarUrl(email)

  if (src && brokenSrc !== src) {
    return (
      <img
        alt=""
        className={cn(SIZES[size], 'shrink-0 rounded-full object-cover', className)}
        onError={() => setBrokenSrc(src)}
        src={src}
      />
    )
  }

  const hue = seedHue(name || '?')
  return (
    <div
      className={cn(
        SIZES[size],
        'flex shrink-0 items-center justify-center rounded-full font-semibold text-white',
        className,
      )}
      style={{ background: `linear-gradient(135deg, hsl(${hue} 65% 48%), hsl(${(hue + 40) % 360} 70% 38%))` }}
    >
      {initialsOf(name || '?')}
    </div>
  )
}
