import { defineFixture } from '../../../component-fixtures/component-fixture'
import { ConfirmationDialogProvider } from '@/components/dismiss/confirmation/confirmation-dialog'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotOwnTool } from '../../../../../shared/bot-tools'
import { useInvestmentGrid } from './InvestmentGrid'
import { useInvestmentSection } from './InvestmentCatalog'
import { createGlobalSettingsFixture } from '../../../../../shared/settings/global-settings-test-fixture'
import { InvestmentSetup } from './InvestmentStep'
import { InvestmentToolRow } from './InvestmentToolRow'

const bot: Bot = {
  id: 'sample-investment',
  name: 'Research',
  hostId: 'local',
  folder: 'sample',
  folderWorkspaceId: 'fw-sample',
  agent: 'pi',
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId: null,
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
}

const tool: BotOwnTool = {
  name: 'kis',
  detail: '',
  remote: false,
  managed: { provider: 'investment', id: 'kis', meta: { environment: 'live', orders: true } }
}

function Section() {
  const section = useInvestmentSection({
    bot,
    query: '',
    tools: [{ tool, app: null, problem: undefined }],
    onSetup: () => {},
    onManage: () => {}
  })
  return <div className="@container rounded-xl border bg-card px-4 pb-4">{section?.content}</div>
}

const setup = (id: string, previous?: BotOwnTool) => (
  <div className="rounded-xl border bg-card">
    <InvestmentSetup
      id={id}
      previous={previous}
      bot={bot}
      onClose={() => {}}
      onBack={() => {}}
      onManage={() => {}}
    />
  </div>
)

const english = { settings: createGlobalSettingsFixture({ uiLanguage: 'en' }) }
function clearKorea() {
  window.localStorage.removeItem('loupist:prefs:bot-apps:v1')
}
export const catalog = defineFixture({
  width: 920,
  store: english,
  setup: clearKorea,
  render: () => <Section />
})
export const korean = defineFixture({
  width: 920,
  store: { settings: createGlobalSettingsFixture({ uiLanguage: 'ko' }) },
  render: () => <Section />
})
export const korea = defineFixture({
  store: english,
  setup: clearKorea,
  width: 920,
  render: () => <Section />,
  interact: (frame) => {
    const toggle = frame.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-checked="false"]'
    )
    toggle?.click()
  }
})
export const paper = defineFixture({ width: 460, render: () => setup('kis') })
export const dart = defineFixture({ width: 460, render: () => setup('dart') })
export const pro = defineFixture({ width: 460, render: () => setup('coingecko') })
export const local = defineFixture({ width: 460, render: () => setup('alpaca') })
export const exchange = defineFixture({ width: 460, render: () => setup('upbit') })
export const reconnect = defineFixture({
  width: 520,
  render: () => (
    <ConfirmationDialogProvider>
      <InvestmentToolRow bot={bot} entry={{ app: null, tool, problem: undefined }} />
      <InvestmentToolRow
        bot={bot}
        entry={{
          app: null,
          tool: {
            ...tool,
            name: 'alpaca',
            managed: {
              provider: 'investment',
              id: 'alpaca',
              meta: { environment: 'paper', orders: false }
            }
          },
          problem: undefined
        }}
      />
      <InvestmentToolRow
        bot={bot}
        entry={{ app: null, tool: { ...tool, keyMissing: true }, problem: undefined }}
      />
      <InvestmentToolRow bot={bot} entry={{ app: null, tool, problem: { kind: 'failed' } }} />
    </ConfirmationDialogProvider>
  )
})
export const live = defineFixture({
  width: 460,
  render: () => setup('kis', tool),
  interact: (frame) => frame.querySelector<HTMLButtonElement>('button[role="switch"]')?.click()
})

export const profile = defineFixture({
  width: 460,
  store: english,
  render: () => (
    <InvestmentSetup
      id="fred"
      target={{ kind: 'local' }}
      onClose={() => {}}
      onBack={() => {}}
      onManage={() => {}}
    />
  )
})
export const reuse = defineFixture({
  width: 460,
  store: english,
  render: () => (
    <InvestmentSetup
      id="kis"
      bot={bot}
      profile={{
        ...tool,
        id: 'demo-profile',
        transport: 'http',
        sharedProcess: false,
        agentsOff: [],
        workspaces: { later: false, on: [], off: [] },
        managed: {
          provider: 'investment',
          id: 'kis',
          meta: { orders: false, environment: 'live', account: true, revision: 'demo' }
        }
      }}
      onClose={() => {}}
      onBack={() => {}}
      onManage={() => {}}
    />
  )
})

function verificationFailure(message: string) {
  return defineFixture({
    width: 460,
    store: english,
    setup: () => {
      Reflect.set(window.api, 'runtime', {
        ...window.api.runtime,
        call: async () => ({ ok: false, error: { code: 'runtime_error', message } })
      })
    },
    render: () => setup('kis', tool),
    interact: async (frame) => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      for (const input of frame.querySelectorAll<HTMLInputElement>('input')) {
        setValue?.call(input, input.type === 'password' ? 'example' : '1234567890')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      frame.querySelector<HTMLButtonElement>('button[role="switch"]')?.click()
      await new Promise((resolve) => requestAnimationFrame(resolve))
      frame.querySelector('form')?.requestSubmit()
    }
  })
}
export const retry = verificationFailure('EGW00133')
export const quota = verificationFailure('INVESTMENT_QUOTA')

function editFixture(account: boolean, ko: boolean) {
  return defineFixture({
    width: 460,
    store: { settings: createGlobalSettingsFixture({ uiLanguage: ko ? 'ko' : 'en' }) },
    render: () => (
      <div className="rounded-xl border bg-card">
        <InvestmentSetup
          id="kis"
          target={{ kind: 'local' }}
          previous={{
            ...tool,
            id: 'demo-profile',
            transport: 'http',
            sharedProcess: false,
            agentsOff: [],
            workspaces: { later: true, on: [], off: [] },
            managed: {
              provider: 'investment',
              id: 'kis',
              meta: {
                auth: 'broker',
                orders: account,
                environment: account ? 'live' : 'paper',
                account,
                revision: 'demo'
              }
            }
          }}
          onClose={() => {}}
          onBack={() => {}}
          onManage={() => {}}
        />
      </div>
    )
  })
}

export const editPaper = editFixture(false, false)
export const editLive = editFixture(true, true)
export const toss = defineFixture({ width: 460, store: english, render: () => setup('toss') })

function ConnectedGrid() {
  const { content } = useInvestmentGrid({
    tools: [
      tool,
      {
        ...tool,
        name: 'kiwoom',
        managed: {
          provider: 'investment',
          id: 'kiwoom',
          meta: { environment: 'paper', orders: false }
        }
      }
    ],
    profiles: true,
    query: 'Korean stocks',
    onSetup: () => {},
    onManage: () => {}
  })
  return <div className="@container rounded-xl border bg-card px-4 pb-4">{content}</div>
}

export const connected = defineFixture({
  width: 920,
  store: english,
  render: () => <ConnectedGrid />
})
