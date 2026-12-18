import { createContext, useContext } from 'react'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node } from '@tiptap/pm/model'
import type { split } from '../../../../shared/loupist/lens-sections'
import type { GroupedCitedSource } from './lens-api'
import { LensCitation } from './lens-markdown'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

export const Sources = createContext<{
  byId: Map<string, GroupedCitedSource>
  onCitation: (id: string) => void
} | null>(null)

function CitationChip({ node }: NodeViewProps) {
  const sources = useContext(Sources)
  const id = String(node.attrs.ref)
  const group = sources?.byId.get(id)
  const source = group?.primary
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
            <span className="truncate text-2xs">{group ? group.index : id}</span>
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

export const citationChip = LensCitation.extend({
  addNodeView: () => ReactNodeViewRenderer(CitationChip)
})

export function noteBadges(
  doc: Node,
  template: HTMLElement | null,
  sections: ReturnType<typeof split>
) {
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

export function duplicateCitationDecorations(
  doc: Node,
  byId: Map<string, GroupedCitedSource>
): Decoration[] {
  const decorations: Decoration[] = []
  doc.descendants((node, pos, parent) => {
    if (node.type.name !== 'lensCitation' || !parent) {
      return
    }
    const index = byId.get(String(node.attrs.ref))?.index
    if (index === undefined) {
      return
    }
    const before = doc.resolve(pos).nodeBefore
    if (
      before?.type.name === 'lensCitation' &&
      byId.get(String(before.attrs.ref))?.index === index
    ) {
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          style: 'display:none',
          'aria-hidden': 'true'
        })
      )
    }
  })
  return decorations
}
