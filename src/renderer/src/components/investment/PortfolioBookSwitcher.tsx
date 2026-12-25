import { useTranslate } from '@/i18n/use-translate'
import type { Book } from '../../../../shared/loupist/portfolio'
import { Badge } from '../ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'

export function PortfolioBookSwitcher({
  books,
  selectedBookId,
  children,
  onSelectBook
}: {
  books: readonly Book[]
  selectedBookId: string | null
  children: React.ReactNode
  onSelectBook: (nextBookId: string | null) => void
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <Tabs value={selectedBookId ?? ''} onValueChange={(id) => onSelectBook(id || null)}>
      <TabsList
        size="segmented"
        aria-label={t('investment.portfolioView.switcherLabel', 'Portfolios')}
        className="w-full flex-wrap justify-start group-data-[orientation=horizontal]/tabs:h-auto"
      >
        <TabsTrigger value="" data-portfolio-tab="all" className="max-w-full flex-none">
          <span className="truncate">
            {t('investment.portfolioView.allSummary', 'All portfolios')}
          </span>
          <span className="font-mono text-2xs tabular-nums text-muted-foreground">
            {books.length}
          </span>
        </TabsTrigger>
        {books.map((book) => (
          <TabsTrigger
            key={book.book}
            value={book.book}
            data-portfolio-tab={book.book}
            className="max-w-full flex-none"
          >
            <span className="max-w-56 truncate">{book.name}</span>
            <Badge variant={book.mode === 'paper' ? 'secondary' : 'outline'} compact>
              {book.mode === 'paper'
                ? t('investment.programs.paper', 'Paper')
                : t('investment.chart.status.live', 'Live')}
            </Badge>
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {book.positions.length}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent className="mt-4" key={selectedBookId ?? ''} value={selectedBookId ?? ''}>
        {children}
      </TabsContent>
    </Tabs>
  )
}
