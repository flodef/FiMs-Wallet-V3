import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UiDrawer } from './ui-drawer.tsx'

// jsdom has no <dialog> modal support: stub showModal/close as spies that
// flip the open property like the real implementation.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const closeSpy = vi.fn(function (this: HTMLDialogElement) {
  this.open = false
})
const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
  this.open = true
})

beforeEach(() => {
  // jsdom lacks matchMedia — stub a no-preference answer.
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        addEventListener: () => {},
        matches: false,
        media: query,
        removeEventListener: () => {},
      }),
    })
  }
  closeSpy.mockClear()
  showModalSpy.mockClear()
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: closeSpy })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: showModalSpy })
})

function renderDrawer(root: Root, open: boolean, onClose = vi.fn()) {
  return act(async () => {
    root.render(
      <UiDrawer label="test drawer" onClose={onClose} open={open}>
        <div>content</div>
      </UiDrawer>,
    )
  })
}

describe('ui-drawer', () => {
  describe('expected behavior', () => {
    it('should call dialog.close once after the close animation delay', async () => {
      // ARRANGE
      expect.assertions(3)
      vi.useFakeTimers()
      const container = document.createElement('div')
      document.body.append(container)
      const root = createRoot(container)
      await renderDrawer(root, true)
      const dialog = container.querySelector('dialog') as HTMLDialogElement

      // ACT
      await renderDrawer(root, false)
      const callsBeforeTimer = closeSpy.mock.calls.length
      await act(async () => {
        vi.advanceTimersByTime(250)
      })

      // ASSERT
      expect(callsBeforeTimer).toBe(0)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(dialog.open).toBe(false)
      vi.useRealTimers()
      root.unmount()
    })

    it('should cancel the pending close when reopening during the slide-out', async () => {
      // ARRANGE
      expect.assertions(2)
      vi.useFakeTimers()
      const container = document.createElement('div')
      document.body.append(container)
      const root = createRoot(container)
      await renderDrawer(root, true)

      // ACT
      await renderDrawer(root, false)
      await act(async () => {
        vi.advanceTimersByTime(100)
      })
      await renderDrawer(root, true)
      await act(async () => {
        vi.advanceTimersByTime(300)
      })

      // ASSERT
      expect(closeSpy).not.toHaveBeenCalled()
      expect(showModalSpy).toHaveBeenCalled()
      vi.useRealTimers()
      root.unmount()
    })

    it('should route Esc (cancel event) to onClose without closing by itself', async () => {
      // ARRANGE
      expect.assertions(1)
      const container = document.createElement('div')
      document.body.append(container)
      const root = createRoot(container)
      const onClose = vi.fn()
      await renderDrawer(root, true, onClose)
      const dialog = container.querySelector('dialog') as HTMLDialogElement

      // ACT
      await act(async () => {
        const event = new Event('cancel', { cancelable: true })
        dialog.dispatchEvent(event)
      })

      // ASSERT
      expect(onClose).toHaveBeenCalledTimes(1)
      root.unmount()
    })
  })
})
