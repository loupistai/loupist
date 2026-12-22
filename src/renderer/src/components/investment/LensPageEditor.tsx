// @protected-copy scope=file
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import 'katex/dist/katex.min.css'
import '@/assets/rich-markdown-editor.css'
import { EditorContent, ReactNodeViewRenderer, useEditor, type Editor } from '@tiptap/react'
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
import { useRichMarkdownPendingSerialization } from '../editor/rich-markdown/document/useRichMarkdownPendingSerialization'
import { createRichMarkdownEditorCodec } from '../editor/rich-markdown/document/rich-markdown-source-transport'
import { encodeRawMarkdownHtmlForRichEditor } from '../editor/rich-markdown/raw-source/raw-markdown-html'
import { captureViewEditGeneration } from '../editor/save/flush/editor-stale-view-edit'
import { useInvestmentVisible } from './investment-visibility'
import { groupCitedSources, lensLinkResolver, type LensLibraryPage } from './lens-api'
import {
  citationChip,
  duplicateCitationDecorations,
  noteBadges,
  Sources
} from './lens-editor-decorations'
import { LensWikiLink, WikiLinks } from './LensWikiLink'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import { LensMarkdownBoundary } from './LensMarkdownBoundary'
import { refreshWikiLinks, canEditLensMarkdown, lensMarkdownOptions } from './lens-markdown'

type LensPageEditorProps = {
  cancelRef?: React.RefObject<(() => void) | null>
  flushRef?: React.RefObject<(() => void) | null>
  body: string
  readOnly: boolean
  pages: LensLibraryPage[]
  citations?: CitationSnapshot[]
  onChange: (body: string) => void
  onCitation: (id: string) => void
  onLink: (url: string) => void
}

function LensRichMarkdownEditor({
  body,
  readOnly,
  pages,
  citations,
  onChange,
  onCitation,
  onLink,
  showSource,
  cancelRef,
  flushRef,
  setMode
}: LensPageEditorProps & {
  showSource: () => void
  setMode: (mode: 'preview' | 'rich' | 'source') => void
}) {
  const t = useTranslate()
  const root = useRef<HTMLDivElement>(null)
  const badge = useRef<HTMLSpanElement>(null)
  const ownedSections = useMemo(() => split(body).filter((section) => section.depth > 0), [body])
  const sources = useMemo(
    () => ({ byId: groupCitedSources(body, citations ?? []).byId, onCitation }),
    [body, citations, onCitation]
  )
  const sourcesByIdRef = useRef(sources.byId)
  const sectionsRef = useRef(ownedSections)
  const [codec] = useState(() => createRichMarkdownEditorCodec())
  const [options] = useState(() =>
    lensMarkdownOptions(
      body,
      citationChip,
      ReactNodeViewRenderer(LensWikiLink, { stopEvent: () => false }),
      codec
    )
  )
  const originalSourceRef = useRef(body)
  const baseCanonicalRef = useRef('')
  const lastCommittedMarkdownRef = useRef(body)
  const active = useRef<Editor | null>(null)
  const fileId = useId()
  const visible = useInvestmentVisible()
  const onContentChangeRef = useRef(onChange)
  const reconcileRoundTripRef = useRef((markdown: string) => {
    const editor = active.current
    if (!editor?.markdown) {
      return null
    }
    const json = editor.markdown.parse(encodeRawMarkdownHtmlForRichEditor(markdown, codec))
    const doc = editor.schema.nodeFromJSON(json)
    doc.check()
    return editor.markdown.serialize(doc.toJSON())
  })
  const {
    serializeTimerRef,
    pendingEditGenerationRef,
    flushPendingSerialization,
    flushOnFocusLeave
  } = useRichMarkdownPendingSerialization({
    fileId,
    editorRef: active,
    originalSourceRef,
    baseCanonicalRef,
    lastCommittedMarkdownRef,
    onContentChangeRef,
    reconcileRoundTripRef
  })
  useLayoutEffect(() => {
    onContentChangeRef.current = onChange
  }, [onChange])
  useLayoutEffect(() => {
    if (cancelRef) {
      cancelRef.current = () => {
        if (serializeTimerRef.current !== null) {
          window.clearTimeout(serializeTimerRef.current)
          serializeTimerRef.current = null
          pendingEditGenerationRef.current = null
        }
      }
    }
    if (flushRef) {
      flushRef.current = flushPendingSerialization
    }
    window.addEventListener('beforeunload', flushPendingSerialization)
    return () => {
      window.removeEventListener('beforeunload', flushPendingSerialization)
      if (cancelRef) {
        cancelRef.current = null
      }
      if (flushRef) {
        flushRef.current = null
      }
    }
  }, [flushPendingSerialization, flushRef, cancelRef, serializeTimerRef, pendingEditGenerationRef])
  useLayoutEffect(() => {
    if (!visible) {
      flushPendingSerialization()
    }
  }, [visible, flushPendingSerialization])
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
        'aria-label': t('investment.lens.documentBody', 'Page text'),
        spellcheck: 'false'
      },
      decorations: ({ doc }) => {
        const notes = noteBadges(doc, badge.current, sectionsRef.current)
        const hidden = duplicateCitationDecorations(doc, sourcesByIdRef.current)
        return hidden.length ? notes.add(doc, hidden) : notes
      },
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
      if (serializeTimerRef.current !== null) {
        window.clearTimeout(serializeTimerRef.current)
      } else {
        pendingEditGenerationRef.current = captureViewEditGeneration(fileId)
      }
      serializeTimerRef.current = window.setTimeout(flushPendingSerialization, 300)
    }
  })
  useLayoutEffect(() => {
    if (!editor) {
      return
    }
    active.current = editor
    try {
      editor.state.doc.check()
      const canonical = editor.getMarkdown()
      baseCanonicalRef.current = canonical
      setMode(canEditLensMarkdown(originalSourceRef.current, canonical) ? 'rich' : 'preview')
    } catch {
      setMode('source')
    }
    return () => {
      active.current = null
    }
  }, [editor, setMode])
  useLayoutEffect(() => {
    sectionsRef.current = ownedSections
    sourcesByIdRef.current = sources.byId
    if (editor) {
      editor.view.dispatch(editor.state.tr.setMeta('citationsUpdated', true))
    }
  }, [editor, sources.byId, ownedSections])
  useLayoutEffect(() => {
    if (editor) {
      refreshWikiLinks(editor, (target) => !!links.resolve(target))
    }
  }, [editor, links])
  useLayoutEffect(() => {
    editor?.setEditable(!readOnly, false)
  }, [editor, readOnly])
  return (
    <div
      ref={root}
      onBlur={flushOnFocusLeave}
      onCompositionEnd={() => {
        flushPendingSerialization()
        queueMicrotask(flushPendingSerialization)
      }}
      className="group/editor min-w-0 [&_[data-doc-link-target]]:cursor-pointer"
    >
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
  const [mode, setMode] = useState<'rich' | 'preview' | 'source' | 'checking'>('checking')
  const showSource = () => {
    props.flushRef?.current?.()
    setMode('source')
  }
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
        <LensMarkdownBoundary onFailure={showSource}>
          <LensRichMarkdownEditor
            {...props}
            readOnly={props.readOnly || mode !== 'rich'}
            setMode={setMode}
            showSource={showSource}
          />
        </LensMarkdownBoundary>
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
            setMode('checking')
          }}
        >
          {t('investment.lens.richText', 'Rich text')}
        </Button>
      </div>
      <Textarea
        aria-label={t('investment.lens.documentBody', 'Page text')}
        variant="code"
        data-lens-markdown=""
        spellCheck={false}
        className="field-sizing-content min-h-64 resize-y"
        value={props.body}
        readOnly={props.readOnly}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
    </div>
  )
}
