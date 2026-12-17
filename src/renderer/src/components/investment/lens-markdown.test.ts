import { Editor } from '@tiptap/core'
import { expect, it } from 'vitest'
import { commitRichMarkdownSerialization } from '../editor/rich-markdown/document/rich-markdown-serialization-commit'
import {
  canEditLensMarkdown,
  lensMarkdownMode,
  lensMarkdownOptions,
  serializeLensMarkdown
} from './lens-markdown'

it('preserves page links, citation atoms and notes when editing a multilingual Lens page', () => {
  const source = '근거 [^c1] [[entity/abc|회사]] [World](loupist:world)\n\n## My Notes\n비공개\n'
  expect(canEditLensMarkdown(source)).toBe(true)
  const editor = new Editor({ element: null, ...lensMarkdownOptions(source) })
  try {
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('lensCitation')
    expect(editor.state.doc.firstChild?.child(3).type.name).toBe('markdownDocLink')
    const refs = {
      baseCanonicalRef: { current: editor.getMarkdown() },
      originalSourceRef: { current: source },
      lastCommittedMarkdownRef: { current: source }
    }
    editor.view.dispatch(editor.state.tr.insertText('New ', 1))
    expect(commitRichMarkdownSerialization(editor, refs, serializeLensMarkdown).markdown).toBe(
      'New 근거 [^c1] [[entity/abc|회사]] [World](loupist:world)\n\n## My Notes\n비공개\n'
    )
  } finally {
    editor.destroy()
  }
})

it('edits a Lens market report without turning consecutive date ranges into a deletion', () => {
  const source = [
    '최근 한 달간 주요 코인의 현물 가격이 23~32% 하락했다.[^crypto-market-december-2026-btc][^crypto-market-december-2026-eth]',
    '',
    '## 현물·파생 시세',
    '조사 기간은 2026-11-16~12-16이며, 펀딩은 10~16일 양수였다.',
    '',
    '| 자산 | 12/16 UTC 종가 | 7일 | 30일 |',
    '|---|---:|---:|---:|',
    '| [BTC](loupist:chart/btc-usd-coinbase) | $43,982.33 | -12.8% | -32.1% |',
    '',
    '## 주요 사건과 해석',
    '- [[theme/crypto-regulation-stablecoin-policy|한국·미국·영국·EU 규제]]에 시행 상태를 기록했다.[^fsc][^customs]',
    '- 12/3~4 BTC 현물 ETF는 약 12.51억 달러 순유출했다. 12/7~9 약 8.09억 달러가 재유입됐지만 12/10~16 공개 다섯 건',
    ''
  ].join('\n')
  expect(lensMarkdownMode(source)).toBe('rich')
  const editor = new Editor({ element: null, ...lensMarkdownOptions(source) })
  try {
    const { doc } = editor.state
    expect(doc.rangeHasMark(0, doc.content.size, editor.schema.marks.strike)).toBe(false)
    const row = doc.child(3).child(1)
    expect(row.child(1).attrs.align).toBe('right')
    expect(row.child(0).firstChild?.firstChild?.marks[0].attrs.href).toBe(
      'loupist:chart/btc-usd-coinbase'
    )
    const refs = {
      baseCanonicalRef: { current: editor.getMarkdown() },
      originalSourceRef: { current: source },
      lastCommittedMarkdownRef: { current: source }
    }
    editor.view.dispatch(editor.state.tr.insertText(' 확인', doc.content.size - 3))
    const { markdown } = commitRichMarkdownSerialization(editor, refs, serializeLensMarkdown)
    expect(markdown).toBe(source.replace('공개 다섯 건', '공개 다섯 건 확인'))
    expect(canEditLensMarkdown(markdown)).toBe(true)
  } finally {
    editor.destroy()
  }
})

it('preserves range syntax in cells alongside intentional strike marks and literal code', () => {
  const source = '| 자산 | 범위 |\n|---|---:|\n| ~~ETH~~ | 23~32% |\n| `12/3~4` | 10~16 |'
  expect(canEditLensMarkdown(source)).toBe(true)
  const canonical = serializeLensMarkdown(source)
  expect(canonical).toContain('~~ETH~~')
  expect(canonical).toContain('`12/3~4`')
  expect(canonical).toContain('23~32%')
  expect(canonical).toContain('10~16')
})

it('keeps raw HTML and reference definitions out of editable rich text', () => {
  expect(lensMarkdownMode('## 본문\n\n<img src="https://example.org/image">')).toBe('preview')
  expect(lensMarkdownMode('See [report][id]\n\n[id]: https://example.org')).toBe('preview')
})
