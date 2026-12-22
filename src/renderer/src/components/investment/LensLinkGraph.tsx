import { useMemo } from 'react'
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import { lensLinkResolver, type LensRow } from './lens-api'

export function LensLinkGraph({
  page,
  body,
  pages,
  backlinks,
  select
}: {
  page: Pick<LensRow, 'id' | 'title'>
  body: string
  pages: LensRow[]
  backlinks: LensRow[]
  select: (id: string) => void
}) {
  const t = useTranslate()
  const resolve = useMemo(() => lensLinkResolver(pages), [pages])
  const links = new Map<string, LensRow>()
  for (const match of body.matchAll(/\[\[([^\]#|\n]{1,512})(?:[#|][^\]\n]*)?\]\]/g)) {
    const target = resolve(match[1])
    if (target && target.id !== page.id) {
      links.set(target.id, target)
    }
  }
  const incoming = backlinks.filter((p) => p.id !== page.id)
  const neighbors = [...new Map([...incoming, ...links.values()].map((p) => [p.id, p])).values()]
  const positions = neighbors.slice(0, 24).map((p, index, nodes) => {
    if (nodes.length > 6) {
      return {
        page: p,
        x: index % 2 ? 78 : 22,
        y: ((Math.floor(index / 2) + 0.5) * 100) / Math.ceil(nodes.length / 2)
      }
    }
    const angle = (2 * Math.PI * index) / nodes.length + (nodes.length === 4 ? Math.PI / 4 : 0)
    return { page: p, x: 50 + 32 * Math.sin(angle), y: 50 - 35 * Math.cos(angle) }
  })
  if (!positions.length) {
    return (
      <p className="text-muted-foreground">
        {t('investment.wiki.noLinks', 'Link another page with [[ ]] to start a graph.')}
      </p>
    )
  }
  return (
    <>
      <div
        style={positions.length > 6 ? { height: Math.ceil(positions.length / 2) * 36 } : undefined}
        className="relative h-44 rounded-md bg-muted/40"
      >
        <svg className="size-full text-muted-foreground/50" aria-hidden="true">
          {positions.map(({ page: target, x, y }) => (
            <line
              key={target.id}
              x1="50%"
              y1="50%"
              x2={`${x}%`}
              y2={`${y}%`}
              stroke="currentColor"
            />
          ))}
        </svg>
        <span className="absolute left-1/2 top-1/2 max-w-2/5 -translate-x-1/2 -translate-y-1/2 truncate rounded-md border bg-secondary px-2 py-1 font-medium text-secondary-foreground">
          {page.title}
        </span>
        {positions.map(({ page: target, x, y }) => (
          <Button
            key={target.id}
            variant="outline"
            size="xs"
            className="absolute max-w-1/3 -translate-x-1/2 -translate-y-1/2"
            style={{ left: `${x}%`, top: `${y}%` }}
            onClick={() => select(target.id)}
          >
            <bdi className="truncate text-2xs">{target.title}</bdi>
          </Button>
        ))}
      </div>
      {neighbors.length > positions.length && (
        <p>
          {t('investment.programs.more', '+{{count}} more', {
            count: neighbors.length - positions.length
          })}
        </p>
      )}
      {(
        [
          [t('investment.wiki.backlinks', 'Backlinks'), ArrowDownLeft, incoming],
          [t('investment.wiki.outgoing', 'Outgoing links'), ArrowUpRight, [...links.values()]]
        ] as const
      ).map(
        ([label, Icon, list]) =>
          list.length > 0 && (
            <section key={label}>
              <h4 className="mb-1 flex items-center gap-1.5 font-medium text-muted-foreground">
                <Icon className="size-3.5" />
                {label}
              </h4>
              {list.map((target) => (
                <Button
                  key={target.id}
                  size="menu"
                  variant="ghost-inset"
                  className="h-auto w-full justify-start whitespace-normal text-left"
                  onClick={() => select(target.id)}
                >
                  <bdi className="font-normal">{target.title}</bdi>
                </Button>
              ))}
            </section>
          )
      )}
    </>
  )
}
