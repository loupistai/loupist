import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'earnings-filing-diff',
  'Find the guidance change buried in a filing.',
  'Build a two-column results vs prior guidance table. Trace one footnote to its effect on comparability. Match fiscal period, currency, consolidation, restatements and accounting basis. Separate the company’s own range from consensus. Update the same Lens company page. Ask the thesis reviewer about material revisions. For a US filing offer SEC EDGAR (contact required), for a Korean one OpenDART.'
)
