import { defineFixture } from '../../component-fixtures/component-fixture'
import type { LensPage, LensSuggestion } from '../../../../shared/loupist/lens-page'
import type { PortfolioSnapshot } from '../../../../shared/loupist/portfolio'
import { KnowledgeRequests, useWorkspaceData } from './WorkspaceData'
import { WorkspaceBooks } from './WorkspaceBooks'
import { LensSuggestionBanner } from './LensRevision'

function stubKnowledgeAccess(): void {
  const loupist: unknown = window.api.loupist
  Reflect.set(window.api, 'loupist', {
    ...(typeof loupist === 'object' ? loupist : {}),
    control: async (req: { action: string }) => {
      if (req.action === 'access') {
        return {
          domain: 'knowledge',
          pending: [
            {
              id: 'req-config-1',
              operation: 'configure',
              processingMode: 'model',
              summary: 'claude-sonnet-4-5',
              blocked: false
            },
            {
              id: 'req-extract-1',
              operation: 'extract',
              summary:
                'Q4 memory revenue rose 18% sequentially on HBM3E shipments while wafer capacity guidance stayed flat for the first half of next year. Gross margin expanded by 340 bps due to richer enterprise SSD mix and lower inventory write-downs across consumer DRAM.',
              blocked: false
            }
          ]
        }
      }
      return { domain: 'knowledge', pending: [] }
    },
    subscribe: () => () => {}
  })
}

const sampleObservedUs = Date.UTC(2026, 11, 24, 9, 0, 0) * 1000
const sampleProposalSnapshot: PortfolioSnapshot = {
  cursor: 12,
  deletedBooks: [],
  books: [
    {
      book: 'global-core',
      name: 'Global Core Equities',
      mode: 'live',
      revision: 2,
      observedUs: sampleObservedUs,
      stream: 'broker-sync',
      seq: 12,
      stale: false,
      positions: [
        {
          positionId: '005930.KS',
          name: 'Samsung Electronics',
          unit: 'shares',
          quantity: { value: '120', scale: 0 },
          assetId: '005930.KS',
          market: 'KRX',
          currency: 'KRW',
          isCash: false,
          valuation: {
            amount: { value: '9360000', scale: 0 },
            observedUs: sampleObservedUs,
            unit: 'KRW',
            currency: 'KRW'
          },
          costBasis: null,
          unrealizedPnl: null
        },
        {
          positionId: 'ASML.AS',
          name: 'ASML Holding',
          unit: 'shares',
          quantity: { value: '12', scale: 0 },
          assetId: 'ASML.AS',
          market: 'EURONEXT',
          currency: 'EUR',
          isCash: false,
          valuation: {
            amount: { value: '8940', scale: 0 },
            observedUs: sampleObservedUs,
            unit: 'EUR',
            currency: 'EUR'
          },
          costBasis: null,
          unrealizedPnl: null
        },
        ...['NVDA', 'TSM', 'MSFT', 'AAPL'].map((ticker) => ({
          positionId: ticker,
          name: ticker,
          unit: 'shares',
          quantity: { value: '10', scale: 0 },
          assetId: ticker,
          market: 'NASDAQ',
          currency: 'USD',
          isCash: false,
          valuation: null,
          costBasis: null,
          unrealizedPnl: null
        }))
      ]
    }
  ],
  pending: [
    {
      id: 'prop-1',
      digest: 'sha256:demo',
      expires: Date.UTC(2026, 11, 27, 9, 0, 0),
      frame: {
        schema: 'portfolio.v1',
        kind: 'delta',
        book: 'global-core',
        stream: 'broker-sync',
        seq: 13,
        baseRevision: 2,
        observedUs: sampleObservedUs + 60_000_000,
        upserts: [
          {
            positionId: '000660.KS',
            name: 'SK hynix',
            unit: 'shares',
            quantity: { value: '20', scale: 0 },
            assetId: '000660.KS',
            market: 'KRX',
            currency: 'KRW',
            isCash: false,
            valuation: {
              amount: { value: '3920000', scale: 0 },
              observedUs: sampleObservedUs + 60_000_000,
              unit: 'KRW',
              currency: 'KRW'
            },
            costBasis: null,
            unrealizedPnl: null
          },
          {
            positionId: '005930.KS',
            name: 'Samsung Electronics',
            unit: 'shares',
            quantity: { value: '150', scale: 0 },
            assetId: '005930.KS',
            market: 'KRX',
            currency: 'KRW',
            isCash: false,
            valuation: {
              amount: { value: '11700000', scale: 0 },
              observedUs: sampleObservedUs + 60_000_000,
              unit: 'KRW',
              currency: 'KRW'
            },
            costBasis: null,
            unrealizedPnl: null
          }
        ],
        removed: ['ASML.AS']
      },
      before: [
        {
          positionId: '005930.KS',
          name: 'Samsung Electronics',
          unit: 'shares',
          quantity: { value: '120', scale: 0 },
          assetId: '005930.KS',
          market: 'KRX',
          currency: 'KRW',
          isCash: false,
          valuation: {
            amount: { value: '9360000', scale: 0 },
            observedUs: sampleObservedUs,
            unit: 'KRW',
            currency: 'KRW'
          },
          costBasis: null,
          unrealizedPnl: null
        },
        {
          positionId: 'ASML.AS',
          name: 'ASML Holding',
          unit: 'shares',
          quantity: { value: '12', scale: 0 },
          assetId: 'ASML.AS',
          market: 'EURONEXT',
          currency: 'EUR',
          isCash: false,
          valuation: {
            amount: { value: '8940', scale: 0 },
            observedUs: sampleObservedUs,
            unit: 'EUR',
            currency: 'EUR'
          },
          costBasis: null,
          unrealizedPnl: null
        },
        ...['NVDA', 'TSM', 'MSFT', 'AAPL'].map((ticker) => ({
          positionId: ticker,
          name: ticker,
          unit: 'shares',
          quantity: { value: '10', scale: 0 },
          assetId: ticker,
          market: 'NASDAQ',
          currency: 'USD',
          isCash: false,
          valuation: null,
          costBasis: null,
          unrealizedPnl: null
        }))
      ],
      after: [
        {
          positionId: '000660.KS',
          name: 'SK hynix',
          unit: 'shares',
          quantity: { value: '20', scale: 0 },
          assetId: '000660.KS',
          market: 'KRX',
          currency: 'KRW',
          isCash: false,
          valuation: {
            amount: { value: '3920000', scale: 0 },
            observedUs: sampleObservedUs + 60_000_000,
            unit: 'KRW',
            currency: 'KRW'
          },
          costBasis: null,
          unrealizedPnl: null
        },
        {
          positionId: '005930.KS',
          name: 'Samsung Electronics',
          unit: 'shares',
          quantity: { value: '150', scale: 0 },
          assetId: '005930.KS',
          market: 'KRX',
          currency: 'KRW',
          isCash: false,
          valuation: {
            amount: { value: '11700000', scale: 0 },
            observedUs: sampleObservedUs + 60_000_000,
            unit: 'KRW',
            currency: 'KRW'
          },
          costBasis: null,
          unrealizedPnl: null
        },
        ...['NVDA', 'TSM', 'MSFT', 'AAPL'].map((ticker) => ({
          positionId: ticker,
          name: ticker,
          unit: 'shares',
          quantity: { value: '10', scale: 0 },
          assetId: ticker,
          market: 'NASDAQ',
          currency: 'USD',
          isCash: false,
          valuation: null,
          costBasis: null,
          unrealizedPnl: null
        }))
      ]
    }
  ]
}

function stubPortfolioProposal(): void {
  const loupist: unknown = window.api.loupist
  Reflect.set(window.api, 'loupist', {
    ...(typeof loupist === 'object' ? loupist : {}),
    portfolio: async () => sampleProposalSnapshot,
    subscribe: () => () => {}
  })
}

function PortfolioProposalView() {
  const data = useWorkspaceData('folder:demo-research', 'portfolio')
  return <WorkspaceBooks data={data} />
}

const samplePage: LensPage = {
  id: 'entity/samsung-electronics',
  kind: 'entity',
  title: 'Samsung Electronics',
  aliases: ['005930.KS'],
  tags: ['semiconductors', 'memory'],
  entities: [{ key: 'samsung-electronics', name: 'Samsung Electronics' }],
  peers: [{ key: 'sk-hynix', name: 'SK hynix' }],
  revision: 4,
  updatedAt: '2026-12-24T09:00:00.000Z',
  updatedBy: 'user',
  archived: false,
  restricted: false,
  body: 'HBM3E qualification completed for primary accelerator customer.\n\n## My Notes\nWatch Q1 foundry utilization before adding.'
}

const sampleSuggestion: LensSuggestion = {
  id: 'sug-1',
  pageId: 'entity/samsung-electronics',
  baseRevision: 3,
  headRevision: 4,
  createdAt: '2026-12-24T09:05:00.000Z',
  summary: 'Updates Q4 HBM3E shipment commentary while preserving your My Notes section.',
  draft: {
    id: 'entity/samsung-electronics',
    kind: 'entity',
    title: 'Samsung Electronics',
    aliases: ['005930.KS'],
    tags: ['semiconductors', 'memory'],
    entities: [{ key: 'samsung-electronics', name: 'Samsung Electronics' }],
    peers: [{ key: 'sk-hynix', name: 'SK hynix' }],
    body: 'HBM3E 12-high shipments began ramping in Q4 alongside stable DRAM pricing.'
  },
  citations: [
    {
      id: 'c1',
      pageIds: ['entity/samsung-electronics'],
      sourceType: 'filing',
      capturedAt: '2026-12-24T09:00:00.000Z',
      origin: 'external_source',
      title: 'FY26 Q4 Preliminary Earnings Release',
      quote: 'High-bandwidth memory volume expanded sharply sequentially during the fourth quarter.'
    }
  ]
}

export const worldAndLens = defineFixture({
  width: 720,
  setup: stubKnowledgeAccess,
  render: () => (
    <div className="space-y-4 bg-background p-4">
      <KnowledgeRequests workspace="folder:demo-research" />
      <LensSuggestionBanner
        page={samplePage}
        suggestion={sampleSuggestion}
        busy={false}
        resolve={() => {}}
      />
    </div>
  ),
  interact: async (frame) => {
    await new Promise((resolve) => setTimeout(resolve, 100))
    const reviewBtn = [...frame.querySelectorAll('button')].find(
      (btn) => btn.getAttribute('aria-expanded') === 'false'
    )
    reviewBtn?.click()
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
})

export const portfolioProposal = defineFixture({
  width: 720,
  setup: stubPortfolioProposal,
  render: () => (
    <div className="bg-background p-4">
      <PortfolioProposalView />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})
