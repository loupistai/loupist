import { Editor, Node, nodeInputRule, nodePasteRule, type NodeViewRenderer } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { parseLoupistObjectLink } from '../../../../shared/loupist/object-link'
import { citationId } from '../../../../shared/loupist/lens-id'
import { hasRichMarkdownReferenceDefinition } from '../editor/markdown/render-mode/markdown-round-trip'
import { RichMarkdownCodeBlockLowlight } from '../editor/rich-markdown/code-blocks/rich-markdown-lowlight'
import { createRichMarkdownEditorCodec } from '../editor/rich-markdown/document/rich-markdown-source-transport'
import { RichMarkdownLink } from '../editor/rich-markdown/links/rich-markdown-link-mark'
import { encodeRawMarkdownHtmlForRichEditor } from '../editor/rich-markdown/raw-source/raw-markdown-html'
import { createRichMarkdownExtensions } from '../editor/rich-markdown/schema/rich-markdown-extensions'

export const LensCitation = Node.create({
  name: 'lensCitation',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes: () => ({ ref: { default: null } }),
  markdownTokenizer: {
    name: 'lensCitation',
    level: 'inline',
    start: () => -1,
    tokenize(source) {
      const match = /^\[\^([a-zA-Z0-9_-]{1,96})\]/.exec(source)
      return match ? { type: 'lensCitation', raw: match[0], text: match[1] } : undefined
    }
  },
  parseMarkdown: (token, helpers) => helpers.createNode('lensCitation', { ref: token.text }),
  renderMarkdown: (node) => `[^${node.attrs?.ref}]`,
  renderText: ({ node }) => `[^${node.attrs.ref}]`,
  renderHTML: ({ node }) => [
    'sup',
    { 'data-lens-citation': node.attrs.ref },
    `[^${node.attrs.ref}]`
  ],
  parseHTML() {
    return [
      {
        tag: 'sup[data-lens-citation]',
        getAttrs: (element) => {
          const ref = citationId.safeParse(element.getAttribute('data-lens-citation'))
          return ref.success ? { ref: ref.data } : false
        }
      }
    ]
  },
  addPasteRules() {
    return [
      nodePasteRule({
        find: /\[\^([a-zA-Z0-9_-]{1,96})\]/g,
        type: this.type,
        getAttributes: (match) => ({ ref: match[1] })
      })
    ]
  },
  addInputRules() {
    return [
      nodeInputRule({
        find: /\[\^[a-zA-Z0-9_-]{1,96}\]$/,
        type: this.type,
        getAttributes: (match) => ({ ref: match[0].slice(2, -1) })
      })
    ]
  }
})

// A page or bundle never authorizes loading local files, network images or interactive code blocks.
const InertImage = Image.extend({
  renderHTML: ({ node }) => [
    'span',
    { class: 'text-muted-foreground' },
    String(node.attrs.alt || node.attrs.src || '')
  ]
}).configure({ inline: true })
const PageLink = RichMarkdownLink.extend({
  renderHTML({ mark }) {
    const href = String(mark.attrs.href ?? '')
    return parseLoupistObjectLink(href)
      ? ['a', { href: `#${href}`, 'data-lens-url': href }, 0]
      : ['span', {}, 0]
  }
}).configure({ openOnClick: false, autolink: false, linkOnPaste: false })

export function lensMarkdownOptions(
  source: string,
  citation = LensCitation,
  wikiLink?: NodeViewRenderer,
  codec = createRichMarkdownEditorCodec()
) {
  // Keep two numeric ranges in one paragraph from pairing as a GFM deletion.
  codec.marked.use({
    extensions: [
      {
        name: 'lensRange',
        level: 'inline',
        tokenizer(source, tokens) {
          return /^~\d/.test(source) && /\d$/.test(tokens.at(-1)?.raw ?? '')
            ? { type: 'text', raw: '~', text: '~' }
            : undefined
        }
      }
    ]
  })
  const extensions = createRichMarkdownExtensions({ codec })
    .filter((extension) => !['image', 'link', 'codeBlock', 'inlineMath'].includes(extension.name))
    .map((extension) =>
      wikiLink && extension.name === 'markdownDocLink' && extension instanceof Node
        ? extension.extend({ addNodeView: () => wikiLink })
        : extension
    )
  return {
    content: encodeRawMarkdownHtmlForRichEditor(source, codec),
    contentType: 'markdown' as const,
    extensions: [...extensions, InertImage, PageLink, RichMarkdownCodeBlockLowlight, citation]
  }
}

export function serializeLensMarkdown(source: string): string | null {
  try {
    const editor = new Editor({ element: null, ...lensMarkdownOptions(source) })
    try {
      editor.state.doc.check()
      return editor.getMarkdown()
    } finally {
      editor.destroy()
    }
  } catch {
    return null
  }
}

export function lensMarkdownMode(source: string) {
  const canonical = serializeLensMarkdown(source)
  if (canonical === null) {
    return 'source'
  }
  return canEditLensMarkdown(source, canonical) ? 'rich' : 'preview'
}

export function canEditLensMarkdown(source: string, canonical = serializeLensMarkdown(source)) {
  if (
    canonical === null ||
    /<\/?[A-Za-z]/.test(source) ||
    hasRichMarkdownReferenceDefinition(source)
  ) {
    return false
  }
  // Formatting and blank lines can normalize. Never silently drop source text on the first edit.
  const meaningful = (text: string) =>
    text.replace(/(\|[ \t]*:?)---+(?=:?[ \t]*\|)/g, '$1---').replace(/\s/g, '')
  return meaningful(source) === meaningful(canonical)
}

export function refreshWikiLinks(editor: Editor, isResolved: (target: string) => boolean) {
  const links = editor.storage.markdownDocLink
  if (links) {
    links.atomic = true
    links.isResolved = isResolved
    editor.view.dispatch(editor.state.tr.setMeta('docLinksUpdated', true))
  }
}
