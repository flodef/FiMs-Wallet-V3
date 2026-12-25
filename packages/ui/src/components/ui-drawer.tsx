import { cn } from '@workspace/ui/lib/utils'
import { type ReactNode, useEffect, useRef, useState } from 'react'

const CLOSE_MS = 200

/** Hand-written side drawer on the native <dialog> element — no Radix, no
 * Base UI: showModal gives the focus trap, Esc handling and the top layer
 * for free. Slides from the right, full width on mobile, 480px cap on
 * desktop; the backdrop click closes, focus returns to the opener natively.
 *
 * `open` is controlled: the drawer never closes itself, it asks through
 * `onClose` and the parent flips the prop. The dialog stays MOUNTED in every
 * state — unmounting on close would kill the slide-out animation and the
 * native focus return. The close sequence: slide-out starts immediately,
 * `dialog.close()` fires after the animation on a ref'd timer; reopening
 * before the deadline cancels it. `visible` drives both the panel slide and
 * the backdrop fade, so the two stay in sync. Content is the caller's
 * business: a drawer whose content derives from a closing selection should
 * retain its last non-null content until the animation ends. */
export function UiDrawer({
  children,
  label,
  onClose,
  open,
}: {
  children: ReactNode
  label: string
  onClose: () => void
  open: boolean
}) {
  const ref = useRef<HTMLDialogElement | null>(null)
  const closeTimer = useRef<number | undefined>(undefined)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (open) {
      // Reopen during the slide-out: cancel the pending native close — the
      // dialog is still open, so the animation just reverses.
      if (closeTimer.current !== undefined) {
        clearTimeout(closeTimer.current)
        closeTimer.current = undefined
      }
      if (!dialog.open) dialog.showModal()
      // Let the initial off-screen position paint before sliding in.
      const frame = requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)))
      return () => cancelAnimationFrame(frame)
    }
    setVisible(false)
    if (dialog.open) {
      if (reduced) {
        dialog.close()
      } else {
        closeTimer.current = window.setTimeout(() => {
          closeTimer.current = undefined
          dialog.close()
        }, CLOSE_MS)
      }
    }
    return undefined
  }, [open])

  // Lock the body scroll while the drawer is up — showModal makes the page
  // inert but Safari still rubber-bands the document behind the backdrop.
  useEffect(() => {
    if (!open) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [open])

  // Never leak a modal dialog or a pending close timer on unmount.
  useEffect(() => {
    const dialog = ref.current
    return () => {
      if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
      if (dialog?.open) dialog.close()
    }
  }, [])

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard dismissal is the native Esc path handled in onCancel — the click handler only covers the backdrop
    <dialog
      aria-label={label}
      className={cn(
        // Position: pin to the right edge, kill the UA centering.
        'fixed inset-y-0 right-0 left-auto m-0 h-full max-h-none w-full max-w-none p-0 sm:max-w-[480px]',
        'border-0 border-border border-l bg-background text-foreground shadow-2xl outline-none',
        'transition-transform duration-200 ease-out motion-reduce:transition-none',
        visible ? 'translate-x-0' : 'translate-x-full',
        // The backdrop fades with the slide: same duration, black/50 visible,
        // transparent while closing or before the enter frame.
        visible ? '[&::backdrop]:bg-black/50' : '[&::backdrop]:bg-black/0',
        '[&::backdrop]:transition-colors [&::backdrop]:duration-200 [&::backdrop]:motion-reduce:transition-none',
      )}
      onCancel={(event) => {
        // Esc — reroute through the controlled close so it animates too.
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        // Clicks on the backdrop land on the dialog element itself; clicks
        // inside the panel hit the inner container instead.
        if (event.target === event.currentTarget) onClose()
      }}
      ref={ref}
    >
      <div
        className="flex h-full w-full flex-col overflow-hidden"
        style={{
          paddingBottom: 'env(safe-area-inset-bottom)',
          paddingLeft: 'env(safe-area-inset-left)',
          paddingRight: 'env(safe-area-inset-right)',
          paddingTop: 'env(safe-area-inset-top)',
        }}
      >
        {children}
      </div>
    </dialog>
  )
}
