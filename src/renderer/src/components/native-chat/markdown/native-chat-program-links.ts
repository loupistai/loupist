import type { Link, LinkReference, Root, RootContent } from 'mdast'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { parseLoupistObjectLink } from '../../../../../shared/loupist/object-link'
import { commentMarkdownParsePlugins } from '../../../../../shared/comment-markdown-parse-plugins'

const parser = unified().use(remarkParse).use(commentMarkdownParsePlugins)

function linkedObjectIds(markdown: string, kind: 'programs' | 'automations'): string[] {
  const definitions = new Map<string, string>()
  const links: (Link | LinkReference)[] = []
  function visit(node: Root | RootContent, excluded = false) {
    // Reference definitions are document-wide, even inside quoted examples.
    if (node.type === 'definition') {
      const key = node.identifier.toUpperCase()
      if (!definitions.has(key)) {
        definitions.set(key, node.url)
      }
    }
    if (!excluded && (node.type === 'link' || node.type === 'linkReference')) {
      links.push(node)
    }
    if ('children' in node) {
      const skipLinks = excluded || node.type === 'blockquote' || node.type === 'delete'
      for (const child of node.children) {
        visit(child, skipLinks)
      }
    }
  }
  visit(parser.parse(markdown))
  const ids = new Set<string>()
  for (const node of links) {
    const url = node.type === 'link' ? node.url : definitions.get(node.identifier.toUpperCase())
    const link = url ? parseLoupistObjectLink(url) : null
    if (link?.kind === kind && link.id) {
      ids.add(link.id)
    }
  }
  return [...ids]
}

export function linkedProgramIds(markdown: string): string[] {
  return linkedObjectIds(markdown, 'programs')
}

export function linkedAutomationIds(markdown: string): string[] {
  return linkedObjectIds(markdown, 'automations')
}
