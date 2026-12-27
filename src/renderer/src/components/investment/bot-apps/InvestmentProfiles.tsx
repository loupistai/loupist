import React, { useRef, useState } from 'react'
import { Landmark } from 'lucide-react'
import { toast } from 'sonner'
import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import { AppsCatalogFrame } from '@/components/bots/apps/AppsCatalogFrame'
import { BotAppStepHeader, BotAppStepHeading } from '@/components/bots/apps/BotAppStepParts'
import type {
  CatalogProfilesProps,
  CatalogEditProps
} from '@/components/bots/apps/bot-app-catalog-plugins'
import { botToolErrorMessage } from '@/components/bots/tools/bot-tools-client'
import { changed } from '@/components/bots/tools/bot-tools-revision'
import { useConfirmationDialog } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { showMcpServerChangeToast } from '@/components/settings/mcp-servers/mcp-server-change-toast'
import { useMcpCapabilityStatus } from '@/components/settings/mcp-servers/use-mcp-capability-status'
import { useMcpServers } from '@/components/settings/mcp-servers/use-mcp-servers'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useTranslate } from '@/i18n/use-translate'
import { removeMcpServer } from '@/runtime/mcp-servers/mcp-servers-client'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import type { McpServer } from '../../../../../shared/mcp-servers/mcp-servers'
import { AppMark, appLine, describeOwnTool, investmentAppOf } from './investment-app-presentation'
import { useInvestmentGrid } from './InvestmentGrid'
import { ReadGrants } from './ReadGrants'
import { InvestmentSetup } from './InvestmentStep'

export function InvestmentProfiles(props: CatalogProfilesProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const t = useTranslate()
  const { status } = useMcpCapabilityStatus(props.target)
  if (status !== 'supported' || isPairedWebClientWindow()) {
    return null
  }
  return (
    <div>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Landmark />
        {t('investment.apps.connections', 'Investment connections')}
      </Button>
      {open ? <ProfileDialog {...props} close={() => setOpen(false)} /> : null}
    </div>
  )
}

function ProfileDialog({
  target,
  onOpenServer,
  close
}: CatalogProfilesProps & { close: () => void }) {
  const t = useTranslate()
  const confirm = useConfirmationDialog()
  const [query, setQuery] = useState('')
  const [step, setStep] = useState<{ id: string; previous?: McpServer; manage?: boolean } | null>(
    null
  )
  const [removing, setRemoving] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const { list, error, reload } = useMcpServers(target)
  const tools = list?.servers ?? []
  const { content, count } = useInvestmentGrid({
    tools,
    profiles: true,
    query,
    onSetup: (id) =>
      setStep({ id, previous: tools.find((server) => investmentAppOf(server)?.id === id) }),
    onManage: (id) =>
      setStep({
        id,
        previous: tools.find((server) => investmentAppOf(server)?.id === id),
        manage: true
      })
  })
  const title = t('investment.apps.connections', 'Investment connections')
  const back = () => setStep(null)
  const open = (server: McpServer) => {
    close()
    onOpenServer({
      id: server.id,
      title: investmentAppOf(server)?.name ?? server.name,
      host: runtimeTargetEnvironmentId(target)
    })
  }
  const remove = async (server: McpServer, name: string) => {
    if (
      !(await confirm({
        surface: 'security',
        title: t('settings.mcpServers.remove.title', 'Remove {{name}}?', { name }),
        description: t(
          'investment.apps.remove',
          'This deletes the saved connection. Linked bots and projects lose access.'
        ),
        confirmLabel: t('settings.mcpServers.remove.confirm', 'Remove'),
        confirmVariant: 'destructive'
      }))
    ) {
      return
    }
    setRemoving(true)
    try {
      await removeMcpServer(target, server.id)
      changed()
      back()
      void showMcpServerChangeToast(
        target,
        t('settings.mcpServers.toast.removed', '{{name}} removed', { name })
      )
    } catch (failure) {
      toast.error(botToolErrorMessage(failure))
    }
    setRemoving(false)
  }
  const previous = step?.previous
  const app = previous && investmentAppOf(previous)
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          close()
        }
      }}
    >
      <DialogContent
        size="flush"
        surface="security"
        showCloseButton={false}
        aria-describedby={undefined}
        data-step={Boolean(step)}
        className="flex h-175 max-h-[calc(100vh-4rem)] flex-col overflow-hidden sm:max-w-[min(57.5rem,calc(100vw-4rem))] data-[step=true]:h-auto data-[step=true]:sm:max-w-115"
      >
        {step || !list ? <DialogTitle className="sr-only">{title}</DialogTitle> : null}
        {step?.manage && app && previous ? (
          <>
            <BotAppStepHeader onBack={back} onClose={close} />
            <div className="scrollbar-sleek overflow-y-auto px-6 pt-1 pb-6">
              <BotAppStepHeading
                logo={<AppMark size="lg" app={app} />}
                title={app.name}
                line={describeOwnTool(previous, t)?.badge ?? appLine(app, t)}
              />
              {!runtimeTargetEnvironmentId(target) && app.kind !== 'local' ? (
                <ReadGrants profile={previous} />
              ) : null}
              {previous.keyMissing ? (
                <p role="alert" className="mb-3 text-sm text-destructive">
                  {t('bots.toolApp.keyMissing', 'Saved key is missing')}
                </p>
              ) : null}
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={removing}
                  onClick={() => void remove(previous, app.name)}
                >
                  {t('settings.mcpServers.remove.confirm', 'Remove')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={removing}
                  onClick={() => setStep({ ...step, manage: false })}
                >
                  {app.fields.length && !previous.keyMissing
                    ? t('investment.apps.editConnection', 'Edit connection')
                    : t('investment.apps.reconnect', 'Reconnect')}
                </Button>
                <Button size="sm" disabled={removing} onClick={() => open(previous)}>
                  {previous.signIn && previous.signIn.state !== 'signed-in'
                    ? t('bots.toolApp.signIn', 'Sign in')
                    : t('bots.connectors.manage', 'Manage')}
                </Button>
              </div>
            </div>
          </>
        ) : step ? (
          <InvestmentSetup
            target={target}
            id={step.id}
            previous={previous}
            onClose={close}
            onManage={open}
            onBack={back}
          />
        ) : !list ? (
          <>
            <BotAppStepHeader onClose={close} />
            <div role="status" className="space-y-3 px-6 pb-6 text-sm">
              {error ?? t('settings.mcpServers.loading', 'Reading MCP servers…')}
              {error ? (
                <Button size="sm" onClick={reload}>
                  {t('settings.mcpServers.retry', 'Retry')}
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <AppsCatalogFrame
            title={title}
            added={null}
            onClose={close}
            query={query}
            onQuery={setQuery}
            searchLabel={t('bots.apps.search', 'Search apps')}
            searchRef={searchRef}
            custom={null}
            chips={null}
            listRef={listRef}
          >
            {content}
            {!count ? (
              <p className="px-2 pt-4 text-sm text-muted-foreground">
                {t('bots.apps.noMatch', 'No app matches “{{query}}”.', { query })}
              </p>
            ) : null}
          </AppsCatalogFrame>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function EditInvestmentProfile({ server, target }: CatalogEditProps) {
  const app = investmentAppOf(server)
  const [previous, setPrevious] = useState<McpServer>()
  const t = useTranslate()
  if (!app?.fields.length || isPairedWebClientWindow()) {
    return null
  }
  const close = () => setPrevious(undefined)
  const title = t('investment.apps.editConnection', 'Edit connection')
  return (
    <>
      <Button variant="outline" size="sm" className="ml-auto" onClick={() => setPrevious(server)}>
        {title}
      </Button>
      {previous ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              close()
            }
          }}
        >
          <DialogContent
            size="flush"
            surface="security"
            showCloseButton={false}
            aria-describedby={undefined}
            className="flex max-h-[calc(100vh-4rem)] flex-col overflow-hidden sm:max-w-115"
          >
            <DialogTitle className="sr-only">{title}</DialogTitle>
            <InvestmentSetup
              id={app.id}
              target={target}
              previous={previous}
              onClose={close}
              onManage={close}
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}
