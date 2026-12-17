// @protected-copy scope=file
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import 'katex/dist/katex.min.css'
import '@/assets/rich-markdown-editor.css'
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
  type Editor
} from '@tiptap/react'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node } from '@tiptap/pm/model'
import { LensToolbar } from './LensToolbar'
import { Lock } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { split } from '../../../../shared/loupist/lens-sections'
import type { CitationSnapshot } from '../../../../shared/loupist/lens-page'
import { parseLoupistObjectLink } from '../../../../shared/loupist/object-link'
import { useRichMarkdownMenuController } from '../editor/rich-markdown/commands/useRichMarkdownMenuController'
import { RichMarkdownDocLinkMenu } from '../editor/rich-markdown/doc-links/RichMarkdownDocLinkMenu'
import {
  commitRow,
  syncDocLinkMenu
} from '../editor/rich-markdown/doc-links/rich-markdown-commands'
import { commitRichMarkdownSerialization } from '../editor/rich-markdown/document/rich-markdown-serialization-commit'
import { citedSources, lensLinkResolver, type LensLibraryPage } from './lens-api'
import { LensWikiLink, WikiLinks } from './LensWikiLink'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import {
  lensMarkdownMode,
  lensMarkdownOptions,
  LensCitation,
  serializeLensMarkdown
} from './lens-markdown'

type LensPageEditorProps = {
  body: string
  readOnly: boolean
  pages: LensLibraryPage[]
  citations?: CitationSnapshot[]
  onChange: (body: string) => void
  onCitation: (id: string) => void
  onLink: (url: string) => void
}

const Sources = createContext<Pick<LensPageEditorProps, 'citations' | 'onCitation'> | null>(null)

function CitationChip({ node }: NodeViewProps) {
  const sources = useContext(Sources)
  const id = String(node.attrs.ref)
  const index = sources?.citations?.findIndex((item) => item.id === id) ?? -1
  const source = sources?.citations?.[index]
  return (
    <NodeViewWrapper as="sup" contentEditable={false}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="secondary-pill"
            size="inlineChip"
            className="mx-0.5 h-4 max-w-32 align-baseline"
            aria-label={source?.title ?? id}
            data-lens-citation={id}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              sources?.onCitation(id)
            }}
          >
            <span className="truncate text-2xs">{source ? index + 1 : id}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          {source
            ? [source.title, source.publishedAt?.slice(0, 10)].filter(Boolean).join(' · ')
            : id}
        </TooltipContent>
      </Tooltip>
    </NodeViewWrapper>
  )
}

const citationChip = LensCitation.extend({
  addNodeView: () => ReactNodeViewRenderer(CitationChip)
})

function noteBadges(doc: Node, template: HTMLElement | null, sections: ReturnType<typeof split>) {
  if (!template || !sections.length) {
    return DecorationSet.empty
  }
  const decorations: Decoration[] = []
  let heading = 0
  doc.forEach((node, pos) => {
    if (node.type.name === 'heading') {
      const section = sections[heading++]
      if (section?.owned && section.depth === node.attrs.level) {
        decorations.push(
          Decoration.widget(pos + node.nodeSize - 1, () => template.cloneNode(true), {
            key: 'notes',
            side: 1
          })
        )
      }
    }
  })
  // Setext and nested headings can differ from the store's section boundaries.
  return heading === sections.length ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

export function scrollToLensHeading(article: HTMLElement | null, index: number) {
  if (!article) {
    return
  }
  const source = article.querySelector<HTMLTextAreaElement>('textarea[data-lens-markdown]')
  if (!source) {
    article
      .querySelectorAll('.rich-markdown-editor > :is(h1,h2,h3,h4,h5,h6)')
      [index]?.scrollIntoView({ block: 'start' })
    return
  }
  let offset = 0
  for (const section of split(source.value)) {
    if (section.depth && index-- === 0) {
      source.focus()
      source.setSelectionRange(offset, offset + section.text.split('\n', 1)[0].length)
      return
    }
    offset += section.text.length
  }
}

function refreshWikiLinks(editor: Editor, isResolved: (target: string) => boolean) {
  const links = editor.storage.markdownDocLink
  if (links) {
    links.atomic = true
    links.isResolved = isResolved
    editor.view.dispatch(editor.state.tr.setMeta('docLinksUpdated', true))
  }
}

function LensRichMarkdownEditor({
  body,
  readOnly,
  pages,
  citations,
  onChange,
  onCitation,
  onLink,
  showSource
}: LensPageEditorProps & { showSource: () => void }) {
  const t = useTranslate()
  const root = useRef<HTMLDivElement>(null)
  const badge = useRef<HTMLSpanElement>(null)
  const ownedSections = useMemo(() => split(body).filter((section) => section.depth > 0), [body])
  const sources = useMemo(
    () => ({ citations: citedSources(body, citations ?? []), onCitation }),
    [body, citations, onCitation]
  )
  const [options] = useState(() =>
    lensMarkdownOptions(
      body,
      citationChip,
      ReactNodeViewRenderer(LensWikiLink, { stopEvent: () => false })
    )
  )
  const originalSourceRef = useRef(body)
  const baseCanonicalRef = useRef('')
  const lastCommittedMarkdownRef = useRef(body)
  const active = useRef<Editor | null>(null)
  const markdownDocuments = useMemo(
    () =>
      pages.flatMap((page) =>
        [...new Set([page.title, ...page.aliases])].map((name) => ({
          filePath: `${page.id}#${name}`,
          relativePath: page.id,
          basename: page.id,
          name
        }))
      ),
    [pages]
  )
  const menu = useRichMarkdownMenuController({ markdownDocuments })
  const links = useMemo(() => ({ resolve: lensLinkResolver(pages) }), [pages])
  function openPage(target: string) {
    const resolved = links.resolve(target)
    const url = `loupist:lens/${resolved?.id ?? target.split('#')[0].trim().toLowerCase()}`
    if (resolved === null) {
      toast.warning(
        t('investment.lens.ambiguousLink', 'Several pages match this link. Use the page ID.')
      )
    } else if (parseLoupistObjectLink(url)) {
      onLink(url)
    } else {
      toast.warning(t('investment.lens.missingLink', 'This page is unavailable.'))
    }
  }
  const editor = useEditor({
    ...options,
    immediatelyRender: false,
    editable: !readOnly,
    editorProps: {
      attributes: {
        class: 'rich-markdown-editor px-0! pt-3! pb-8! min-h-44! wrap-anywhere',
        'aria-label': t('investment.lens.documentBody', 'Page text')
      },
      decorations: ({ doc }) => noteBadges(doc, badge.current, ownedSections),
      handleDOMEvents: {
        keydown: (_view, event) => {
          const target = event.target
          if (
            event.key !== 'Enter' ||
            !(target instanceof HTMLElement) ||
            !target.hasAttribute('data-doc-link-resolved') ||
            isImeOwnedKeyboardEvent(event)
          ) {
            return false
          }
          const link =
            target.querySelector<HTMLElement>('[data-doc-link-target]')?.dataset.docLinkTarget
          if (!link) {
            return false
          }
          event.preventDefault()
          openPage(link)
          return true
        },
        click: (_view, event) => {
          const node =
            event.target instanceof Element
              ? event.target.closest<HTMLElement>('[data-doc-link-target],[data-lens-url]')
              : null
          if (!node) {
            return false
          }
          event.preventDefault()
          const { docLinkTarget, lensUrl } = node.dataset
          if (docLinkTarget) {
            openPage(docLinkTarget)
          } else if (lensUrl && parseLoupistObjectLink(lensUrl)) {
            onLink(lensUrl)
          }
          return true
        }
      },
      handleKeyDown(view, event) {
        const query = menu.docLinkMenuRef.current
        const rows = menu.filteredDocLinkRowsRef.current
        if (!query || !active.current || view.composing || isImeOwnedKeyboardEvent(event)) {
          return false
        }
        if (event.key === 'Escape') {
          menu.setDocLinkMenu(null)
        } else if (!rows.length) {
          return false
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          menu.setSelectedDocLinkIndex(
            (index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
          )
        } else if (event.key === 'Enter' || event.key === 'Tab') {
          commitRow(active.current, query, rows[menu.selectedDocLinkIndexRef.current] ?? rows[0])
        } else {
          return false
        }
        event.preventDefault()
        return true
      }
    },
    onSelectionUpdate: ({ editor: next }) =>
      syncDocLinkMenu(next, root.current, menu.setDocLinkMenu),
    onUpdate: ({ editor: next, transaction }) => {
      if (readOnly || !active.current || !transaction.docChanged) {
        return
      }
      syncDocLinkMenu(next, root.current, menu.setDocLinkMenu)
      const previous = lastCommittedMarkdownRef.current
      const result = commitRichMarkdownSerialization(
        next,
        { originalSourceRef, baseCanonicalRef, lastCommittedMarkdownRef },
        serializeLensMarkdown
      )
      if (result.didSerialize && result.markdown !== previous) {
        onChange(result.markdown)
      }
    }
  })
  useLayoutEffect(() => {
    if (!editor) {
      return
    }
    active.current = editor
    baseCanonicalRef.current = editor.getMarkdown()
    return () => {
      active.current = null
    }
  }, [editor])
  useLayoutEffect(() => {
    if (editor) {
      refreshWikiLinks(editor, (target) => !!links.resolve(target))
    }
  }, [editor, links])
  useLayoutEffect(() => {
    editor?.setEditable(!readOnly, false)
  }, [editor, readOnly])
  return (
    <div ref={root} className="group/editor min-w-0 [&_[data-doc-link-target]]:cursor-pointer">
      <div hidden>
        <Badge ref={badge} variant="compactMuted" className="ml-2 select-none align-middle">
          <Lock />
          {t('investment.lens.userOwned', 'User-owned')}
        </Badge>
      </div>
      <Sources value={sources}>
        <WikiLinks value={links}>
          <EditorContent editor={editor} />
        </WikiLinks>
      </Sources>
      {!readOnly && (
        <div className="sticky bottom-4 z-10 mx-auto hidden w-fit max-w-full rounded-md border bg-popover p-1 shadow-floating group-focus-within/editor:block">
          <LensToolbar editor={editor} showSource={showSource} />
        </div>
      )}
      {menu.docLinkMenu && !readOnly && (
        <RichMarkdownDocLinkMenu
          editor={editor}
          menu={menu.docLinkMenu}
          rows={menu.docLinkRows}
          totalMatches={menu.docLinkTotalMatches}
          selectedIndex={menu.selectedDocLinkIndex}
          onClose={() => menu.setDocLinkMenu(null)}
        />
      )}
    </div>
  )
}

export function LensPageEditor(props: LensPageEditorProps) {
  const t = useTranslate()
  const [mode, setMode] = useState(() => lensMarkdownMode(props.body))
  const showSource = () => setMode('source')
  if (mode !== 'source') {
    return (
      <>
        {mode === 'preview' && (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <Badge variant="compactOutline">{t('investment.wiki.readonly', 'Read only')}</Badge>
            <Button variant="ghost" size="xs" onClick={showSource}>
              {t('investment.lens.markdown', 'Markdown')}
            </Button>
          </div>
        )}
        <LensRichMarkdownEditor
          {...props}
          readOnly={props.readOnly || mode === 'preview'}
          showSource={showSource}
        />
      </>
    )
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        {t('investment.lens.markdown', 'Markdown')}
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            const next = lensMarkdownMode(props.body)
            if (next === 'source') {
              toast.warning(
                t(
                  'investment.lens.keepMarkdown',
                  'Use Markdown to keep all formatting on this page.'
                )
              )
            } else {
              setMode(next)
            }
          }}
        >
          {t('investment.lens.richText', 'Rich text')}
        </Button>
      </div>
      <Textarea
        aria-label={t('investment.lens.documentBody', 'Page text')}
        variant="code"
        data-lens-markdown=""
        className="field-sizing-content min-h-64 resize-y"
        value={props.body}
        readOnly={props.readOnly}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
    </div>
  )
}
