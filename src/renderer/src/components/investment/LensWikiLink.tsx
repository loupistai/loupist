import { createContext, useContext } from 'react'
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { HoverCard, HoverCardTrigger, HoverCardContent } from '../ui/hover-card'
import { useLensRead, type LensLibraryPage, type lensLinkResolver } from './lens-api'

export const WikiLinks = createContext<{
  resolve: ReturnType<typeof lensLinkResolver<LensLibraryPage>>
} | null>(null)

function Preview({ page }: { page: LensLibraryPage }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const preview = useLensRead(page.id, page.revision, page.preview)
  return (
    <div className="space-y-2 text-xs wrap-anywhere">
      <h4 className="text-sm font-semibold">{page.title}</h4>
      <p className="line-clamp-5 leading-5">
        {preview?.error
          ? t('investment.lens.missingLink', 'This page is unavailable.')
          : (preview?.data ?? t('investment.wiki.loading', 'Opening Lens…'))}
      </p>
      <p className="text-muted-foreground">{new Date(page.updatedAt).toLocaleDateString(locale)}</p>
    </div>
  )
}

export function LensWikiLink({ node }: NodeViewProps) {
  const links = useContext(WikiLinks)
  const target = String(node.attrs.target)
  const page = links?.resolve(target)
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <HoverCard openDelay={0}>
        <HoverCardTrigger asChild>
          <span
            data-doc-link-target={target}
            data-doc-link-label={node.attrs.label}
            className={
              page
                ? 'rich-markdown-doc-link'
                : 'rich-markdown-doc-link rich-markdown-doc-link--missing'
            }
          >
            {node.attrs.label ?? page?.title ?? target}
          </span>
        </HoverCardTrigger>
        {links && page && (
          <HoverCardContent side="top" className="w-80">
            <Preview page={page} />
          </HoverCardContent>
        )}
      </HoverCard>
    </NodeViewWrapper>
  )
}
