import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import { useSharedBotHostOf } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import type {
  CatalogPlugin,
  CatalogSectionProps
} from '@/components/bots/apps/bot-app-catalog-plugins'
import { describeOwnTool } from './investment-app-presentation'
import { InvestmentStep } from './InvestmentStep'
import { InvestmentToolRow } from './InvestmentToolRow'
import { EditInvestmentProfile, InvestmentProfiles } from './InvestmentProfiles'
import { useInvestmentGrid, title } from './InvestmentGrid'

export function useInvestmentSection({ bot, tools, ...props }: CatalogSectionProps) {
  const shared = useSharedBotHostOf(bot.hostId)
  const section = useInvestmentGrid({ ...props, tools: tools.map(({ tool }) => tool) })
  return shared || isPairedWebClientWindow() ? null : section
}

export const investmentCatalog: CatalogPlugin = {
  title,
  useSection: useInvestmentSection,
  Step: InvestmentStep,
  Profiles: InvestmentProfiles,
  EditProfile: EditInvestmentProfile,
  describeOwnTool,
  OwnToolRow: InvestmentToolRow
}
