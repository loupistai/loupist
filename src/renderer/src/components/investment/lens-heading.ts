import { split } from '../../../../shared/loupist/lens-sections'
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
