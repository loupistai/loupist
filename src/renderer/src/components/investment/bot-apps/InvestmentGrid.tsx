import { useId } from 'react'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  BotAppCaption,
  BotAppGrid,
  BotAppRow,
  BotAppRowButton
} from '@/components/bots/apps/BotAppRow'
import { ManageButton } from '@/components/bots/apps/BotAppsRows'
import type { BotOwnTool } from '../../../../../shared/bot-tools'
import { matchesAppQuery } from '@/components/bots/apps/bot-app-catalog'
import { useIntlLocale, useTranslate, type Translate } from '@/i18n/use-translate'
import { investmentApps } from '../../../../../shared/loupist/investment-apps'
import { useInvestmentViewPrefs } from '../investment-view-prefs'
import { appLine, AppMark, describeOwnTool, investmentAppOf } from './investment-app-presentation'

const DEFAULTS = { korea: false }
export function title(t: Translate): string {
  return t('investment.apps.title', 'Investing')
}

export function useInvestmentGrid({
  tools,
  query,
  onSetup,
  onManage,
  profiles
}: {
  tools: readonly BotOwnTool[]
  query: string
  onSetup: (id: string) => void
  onManage: (id: string) => void
  profiles?: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const toggle = useId()
  const [prefs, setPrefs] = useInvestmentViewPrefs('loupist:prefs:bot-apps:v1', DEFAULTS)
  const installed = new Map(tools.map((tool) => [investmentAppOf(tool)?.id, tool]))
  const visible = investmentApps(locale, prefs.korea === true)
  const apps = investmentApps(locale, true).filter(
    (app) =>
      (visible.includes(app) || query.trim() || (profiles && installed.has(app.id))) &&
      matchesAppQuery(query, app.id, app.name, app.aliases ?? '', appLine(app, t))
  )
  const region = t('investment.apps.korea', 'Regional · Korea')
  const regional = apps.filter((app) => app.region === 'kr')
  const global = apps.filter((app) => app.region === 'global')
  const grid = (rows: typeof apps) => (
    <BotAppGrid>
      {rows.map((app) => {
        const tool = installed.get(app.id)
        const badge = tool && describeOwnTool(tool, t)?.badge
        return (
          <BotAppRow
            key={app.id}
            name={app.name}
            logo={<AppMark app={app} size="catalog" />}
            added={Boolean(tool)}
            line={badge ?? appLine(app, t)}
            action={
              tool ? (
                <>
                  {profiles && app.fields.length > 0 ? (
                    <BotAppRowButton onClick={() => onSetup(app.id)}>
                      {t('settings.bots.edit', 'Edit')}
                    </BotAppRowButton>
                  ) : null}
                  <ManageButton name={app.name} onClick={() => onManage(app.id)} />
                </>
              ) : !visible.includes(app) ? (
                <BotAppRowButton onClick={() => setPrefs({ korea: true })}>
                  {t('investment.apps.enableKorea', 'Enable Korea')}
                </BotAppRowButton>
              ) : (
                <BotAppRowButton
                  aria-label={t('bots.connectors.addNamed', 'Add {{name}}', { name: app.name })}
                  onClick={() => onSetup(app.id)}
                >
                  {t('bots.apps.add', 'Add')}
                </BotAppRowButton>
              )
            }
          />
        )
      })}
    </BotAppGrid>
  )
  return {
    count: apps.length,
    content: (
      <section aria-label={title(t)}>
        <BotAppCaption
          title={title(t)}
          count={apps.length}
          action={
            !/^ko(-|$)/i.test(locale) ? (
              <div className="flex items-center gap-2">
                <Label htmlFor={toggle} variant="settings">
                  {region}
                </Label>
                <Switch
                  size="compact"
                  id={toggle}
                  checked={prefs.korea === true}
                  onCheckedChange={(korea) => setPrefs({ korea })}
                />
              </div>
            ) : null
          }
        />
        {global.length > 0 ? grid(global) : null}
        {regional.length > 0 ? (
          <>
            <BotAppCaption title={region} count={regional.length} />
            {grid(regional)}
          </>
        ) : null}
      </section>
    )
  }
}
