import { useRef, type ReactNode } from 'react'
import { useWindowedVirtualizer } from '@/lib/list-interaction/use-windowed-command-virtualizer'

export function VirtualRows<T>({
  items,
  children,
  estimate = 32
}: {
  items: T[]
  children: (item: T) => ReactNode
  estimate?: number
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const enabled = items.length > 60
  const {
    virtualizer: list,
    virtualItems,
    totalSize
  } = useWindowedVirtualizer<HTMLDivElement>({
    enabled,
    count: items.length,
    estimateSize: () => estimate,
    getScrollElement: () => scroll.current,
    overscan: 6
  })
  if (!enabled) {
    return <>{items.map((item) => children(item))}</>
  }
  return (
    <div ref={scroll} className="scrollbar-sleek max-h-[60vh] overflow-y-auto">
      <div className="relative" style={{ height: totalSize }}>
        {virtualItems.map(({ index, key, start }) => (
          <div
            key={key}
            className="absolute top-0 w-full"
            ref={list.measureElement}
            data-index={index}
            style={{ transform: `translateY(${start}px)` }}
          >
            {children(items[index])}
          </div>
        ))}
      </div>
    </div>
  )
}
