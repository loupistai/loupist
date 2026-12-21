import type { LensRequest } from '../../shared/loupist/lens-request'
import { translateMain } from '../i18n/main-i18n'
import type { HistorySummary } from './world/publisher'
import { isOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { dialog } from 'electron'
import type { KnowledgeRequest, PortfolioRequest } from '../../shared/rpc-contract/loupist-params'
import type { Notice } from '../../shared/loupist/bridge'
import { z } from 'zod'
import { mainWindow, mainWindowWebContents } from '../window/app-window-registry'
import { requireThat } from './contract'
import { isKnowledgeLookup } from './context/knowledge-access-policy'

export const control = lazyZodSchema(() =>
  z.strictObject({
    action: z.enum(['initializeWorld', 'promoteWorld', 'access', 'accept', 'reject']),
    selector: z.string().min(1).max(4096),
    domain: z.enum(['portfolio', 'knowledge']),
    id: z.string().max(128).optional()
  })
)

export function focused() {
  const window = mainWindow()
  requireThat(
    window && !window.isDestroyed() && window.isFocused(),
    'trusted_confirmation_required'
  )
  return window
}

export type ControlInput = z.infer<typeof control>

export const worldQueueControl = lazyZodSchema(() =>
  z.strictObject({
    selector: z.string().min(1).max(4096),
    cancelRunId: z.uuidv4().optional()
  })
)

export const chatKnowledgeControl = lazyZodSchema(() => {
  const sessionId = z
    .string()
    .min(1)
    .max(256)
    .refine((value) => isOrcaSessionId(value), 'invalid_session_id')
  return z.discriminatedUnion('action', [
    z.strictObject({
      selector: z.string().min(1).max(4096),
      action: z.literal('get'),
      sessionId: sessionId.optional()
    }),
    z.strictObject({
      selector: z.string().min(1).max(4096),
      action: z.literal('setWorkspaceDefault'),
      enabled: z.boolean(),
      sessionId: sessionId.optional()
    }),
    z.strictObject({
      selector: z.string().min(1).max(4096),
      action: z.literal('setSessionOverride'),
      sessionId,
      enabled: z.boolean().nullable()
    })
  ])
})

export const notify = (notice: Notice | { domain: 'worldQueue'; workspace: string }) => {
  const sender = mainWindowWebContents()
  if (sender && !sender.isDestroyed()) {
    try {
      if (notice.domain === 'worldQueue') {
        sender.send('loupist:worldQueueChanged', notice.workspace)
      } else {
        sender.send('loupist:changed', notice)
      }
    } catch {
      /* The frame detached after commit. */
    }
  }
}

export function needsFocus(req: PortfolioRequest | KnowledgeRequest) {
  if ('verb' in req) {
    return !isKnowledgeLookup(req) && !['models', 'status', 'configure'].includes(req.verb)
  }
  return !['list', 'history', 'summary'].includes(req.action)
}

export async function confirmTransition(project: string, detail: HistorySummary[]) {
  const result = await dialog.showMessageBox(focused(), {
    type: 'warning',
    message: translateMain(
      'investment.data.restoreHistoryTitle',
      'Restore project history for {{project}}?',
      {
        project: JSON.stringify(project)
      }
    ),
    buttons: [
      translateMain('common.cancel', 'Cancel'),
      translateMain('investment.data.restoreHistoryAction', 'Restore history')
    ],
    cancelId: 0,
    defaultId: 0,
    detail: [
      ...detail.map(({ seq, configRevision, scopeEpoch }) =>
        translateMain(
          'investment.data.restoreHistorySummary',
          '{{view}} · Changes saved {{seq}} · Settings version {{settings}} · Access version {{access}}',
          {
            view: 'World',
            seq,
            settings: configRevision,
            access: scopeEpoch
          }
        )
      ),
      translateMain(
        'investment.data.restoreHistoryDetail',
        'Loupist will recheck saved sources under current permissions. Other eligible workspaces in this project can see the history and drafts. Authorized CLI and chat sessions can also read published records.'
      )
    ].join('\n')
  })
  return result.response === 1
}

export async function confirmLensEdit(
  project: string,
  request: LensRequest,
  current: unknown,
  signal: AbortSignal
) {
  const window = focused()
  const detail = [
    JSON.stringify(project),
    JSON.stringify(current, null, 2),
    '→',
    JSON.stringify(request, null, 2)
  ].join('\n')
  requireThat(
    detail.length <= 16000 && !/[\p{Cf}\p{Zl}\p{Zp}]/u.test(detail),
    'trusted_confirmation_required'
  )
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: translateMain('investment.wiki.review', 'Review changes'),
    detail,
    buttons: [
      translateMain('common.cancel', 'Cancel'),
      translateMain('investment.wiki.accept', 'Accept edit')
    ],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
    signal
  })
  return response === 1 && !window.isDestroyed() && mainWindow() === window && !signal.aborted
}
