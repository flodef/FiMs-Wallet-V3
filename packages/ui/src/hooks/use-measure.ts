import { useEffect, useRef, useState } from 'react'

/** Hand-written ResizeObserver hook: charts can't rely on a library to
 * know their width. Returns the content-box width in pixels (0 until the
 * first measurement). */
export function useMeasure<T extends HTMLElement>() {
  const ref = useRef<T | null>(null)
  const [width, setWidth] = useState(0)

  useEffect(() => {
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) setWidth(entry.contentRect.width)
    })
    observer.observe(element)
    setWidth(element.getBoundingClientRect().width)
    return () => observer.disconnect()
  }, [])

  return { ref, width }
}
