import { useCallback, useState, type RefObject } from 'react'
import {
  closeLinkActionRequest,
  type LinkActionRequest
} from '@/components/link-actions/link-action-request'
import type { CommentMarkdownLinkClickHandler } from '@/components/comment-markdown/comment-markdown-element-renderers'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { LOUPIST_CHAT_HREF_PREFIX } from '../../../../../../shared/loupist/object-link'
import { routeNativeChatHref } from '../../../../../../shared/native-chat/file-access/native-chat-href-routing'
import { useAppStore } from '../../../../store/index'
import type { AppState } from '@/store/types'
import type { NativeChatFileLinkContext } from './native-chat-file-link-context'
import { resolveNativeChatHttpLinkRouting } from './native-chat-link-target-actions'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { handleNativeChatWebLink } from './native-chat-web-link-actions'
import {
  isTerminalLinkActionActivation,
  isTerminalLinkDirectActivation
} from '@/components/terminal-pane/links/gestures/terminal-link-activation'
import { nativeChatPlainLinkClickBehavior } from './native-chat-link-click-behavior'
import {
  useNativeChatExplicitFileOpener,
  useNativeChatFileLinkClick,
  type NativeChatFileOpener
} from './use-native-chat-file-link-click'

export type NativeChatLinkActions = {
  onLinkClick: CommentMarkdownLinkClickHandler | undefined
  /** Explicit open buttons' file actions, which bypass link-click settings. */
  openFile: NativeChatFileOpener | undefined
  linkActionRequest: LinkActionRequest | null
  /** Shows the popover for a click this hook's own context did not handle. */
  requestLinkActions: (request: LinkActionRequest) => void
  closeLinkActions: (dismissed?: LinkActionRequest) => void
}

export type NativeChatWebLinkSource = Pick<
  NativeChatFileLinkContext,
  'worktreeId' | 'sourceTabId' | 'openWebInOwnerWindow'
>

/** Where a web link opens from, when it should not open from the transcript's own context. */
export type NativeChatWebLinkSourceResolver = (state: AppState) => NativeChatWebLinkSource | null

/** Match terminal destination popovers: files open in Loupist/default app, HTTP(S) links in a browser. */
export function useNativeChatLinkActions(
  context: NativeChatFileLinkContext | null,
  rootRef: RefObject<HTMLElement | null>,
  scope: {
    sessionId: string | null
    isVisible: boolean
    resolveWebLinkSource?: NativeChatWebLinkSourceResolver
  }
): NativeChatLinkActions {
  const [linkActionRequest, setLinkActionRequest] = useState<LinkActionRequest | null>(null)
  const openFile = useNativeChatExplicitFileOpener(context)
  const scopeKey = JSON.stringify([
    context?.worktreeId,
    context?.runtimeEnvironmentId,
    scope.sessionId
  ])
  const [previousScopeKey, setPreviousScopeKey] = useState(scopeKey)
  if (previousScopeKey !== scopeKey || (!scope.isVisible && linkActionRequest !== null)) {
    setPreviousScopeKey(scopeKey)
    setLinkActionRequest(null)
  }
  const closeLinkActions = useCallback((dismissed?: LinkActionRequest) => {
    setLinkActionRequest((current) => closeLinkActionRequest(current, dismissed))
  }, [])

  const onLinkClick = useNativeChatLinkClick(
    context,
    setLinkActionRequest,
    rootRef,
    scope.resolveWebLinkSource
  )
  return {
    onLinkClick,
    openFile,
    linkActionRequest,
    requestLinkActions: setLinkActionRequest,
    closeLinkActions
  }
}

async function followLoupistLink(
  href: string,
  context: NativeChatFileLinkContext,
  row?: HTMLElement | null
) {
  const seat = row?.closest<HTMLElement>('[data-group-session]')?.dataset
  const reply = row && {
    at: Number(row.dataset.nativeChatBotReplyAt),
    message: row.dataset.nativeChatBotReplyId ?? '',
    botId: seat?.groupBot,
    session: seat?.groupSession,
    operation: seat?.groupTurn
  }
  const opened = await import('@/components/investment/open-chat-object')
    .then(({ openChatObject }) => openChatObject(href.slice(1), context, reply ?? undefined))
    .catch(() => false)
  if (!opened) {
    toast.error(
      translate('investment.unavailable', 'This view is unavailable in the current workspace.')
    )
  }
}

/** One transcript's link clicks; `request` shows the shared destination popover. A group room
 *  has one popover and a link context per member, so it calls this once per member. */
export function useNativeChatLinkClick(
  context: NativeChatFileLinkContext | null,
  request: (request: LinkActionRequest) => void,
  rootRef: RefObject<HTMLElement | null>,
  resolveWebLinkSource?: NativeChatWebLinkSourceResolver
): CommentMarkdownLinkClickHandler | undefined {
  const openFileLink = useNativeChatFileLinkClick(context, request, rootRef)
  const onLinkClick = useCallback<CommentMarkdownLinkClickHandler>(
    (event, href) => {
      if (!context) {
        return
      }
      if (href?.startsWith(LOUPIST_CHAT_HREF_PREFIX)) {
        event.preventDefault()
        event.stopPropagation()
        const row = event.currentTarget.closest<HTMLElement>('[data-native-chat-bot-reply-at]')
        void followLoupistLink(href, context, row)
        return
      }
      const route = routeNativeChatHref(href)
      if (route.kind === 'file') {
        openFileLink?.(event, href)
        return
      }
      if (route.kind === 'web' && /^mailto:/i.test(route.url)) {
        const openMailto = window.api.shell.openMailto
        if (!openMailto || isWebClientLocation()) {
          return
        }
        const behavior = nativeChatPlainLinkClickBehavior(useAppStore.getState().settings)
        const direct = isTerminalLinkDirectActivation(event)
        if (!direct && !(isTerminalLinkActionActivation(event) && behavior !== 'none')) {
          return
        }
        event.preventDefault()
        const run = (): void => void openMailto(route.url).catch(() => undefined)
        if (direct || behavior === 'open') {
          run()
          return
        }
        const anchor = event.currentTarget
        request({
          anchorX: event.detail === 0 ? anchor.getBoundingClientRect().left : event.clientX,
          anchorY: event.detail === 0 ? anchor.getBoundingClientRect().bottom : event.clientY,
          destination: route.url,
          kind: 'url',
          restoreFocus: () =>
            (anchor.isConnected ? anchor : rootRef.current)?.focus({ preventScroll: true }),
          primary: {
            external: true,
            label: translate(
              'auto.components.terminal.pane.TerminalLinkActionPopover.openLink',
              'Open link'
            ),
            run
          }
        })
        return
      }
      if (route.kind !== 'web' || !/^https?:/i.test(route.url)) {
        return
      }
      // Read at click time: settings and workspace ownership must not re-render the transcript.
      const state = useAppStore.getState()
      const source = resolveWebLinkSource?.(state) ?? context
      const plainClickBehavior = nativeChatPlainLinkClickBehavior(state.settings)
      const anchor = event.currentTarget
      handleNativeChatWebLink(event, route.url, {
        worktreeId: source.worktreeId,
        sourceTabId: source.sourceTabId,
        openWebInOwnerWindow: source.openWebInOwnerWindow,
        ...resolveNativeChatHttpLinkRouting(state, source.worktreeId, route.url),
        actionsEnabled: plainClickBehavior === 'actions',
        plainClickBehavior,
        restoreFocus: () =>
          (anchor.isConnected ? anchor : rootRef.current)?.focus({ preventScroll: true }),
        request
      })
    },
    [context, openFileLink, request, rootRef, resolveWebLinkSource]
  )

  return context ? onLinkClick : undefined
}
