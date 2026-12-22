import type { Article } from './article'

export function articleWindows(article: Article) {
  const windows: Article[] = []
  let sentences: string[] = []
  let bytes = 0
  for (const sentence of article.sentences) {
    const n = Buffer.byteLength(sentence)
    if (sentences.length >= 64 || bytes + n > 16 * 1024) {
      windows.push({ ...article, sentences })
      sentences = []
      bytes = 0
    }
    sentences.push(sentence)
    bytes += n
  }
  if (sentences.length) {
    windows.push({ ...article, sentences })
  }
  return windows
}
