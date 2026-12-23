import type { McpServer } from '../../../../../shared/mcp-servers/mcp-servers'
import type { McpServerSubPage } from '@/components/settings/mcp-servers/mcp-server-sub-page'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type React from 'react'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotOwnTool } from '../../../../../shared/bot-tools'
import type { Translate } from '@/i18n/use-translate'
import type { BotToolApp } from './bot-tool-apps'

export type CatalogSectionProps = {
  bot: Bot
  tools: readonly BotToolApp[]
  query: string
  onSetup: (id: string) => void
  onManage: () => void
}

export type CatalogStepProps = {
  bot: Bot
  id: string
  onBack?: () => void
  onClose: () => void
  onManage: () => void
}

export type CatalogProfilesProps = {
  target: RuntimeClientTarget
  onOpenServer: (page: McpServerSubPage) => void
}

export type CatalogEditProps = { server: McpServer; target: RuntimeClientTarget }

export type CatalogPlugin = {
  EditProfile: React.ComponentType<CatalogEditProps>
  Profiles: React.ComponentType<CatalogProfilesProps>
  title: (t: Translate) => string
  useSection: (props: CatalogSectionProps) => { content: React.ReactNode; count: number } | null
  Step: React.ComponentType<CatalogStepProps>
  describeOwnTool: (
    tool: BotOwnTool,
    t: Translate
  ) =>
    | {
        name: string
        line: string
        badge?: React.ReactNode
        logo: (size: 'sm' | 'catalog') => React.ReactNode
      }
    | undefined
  OwnToolRow: React.ComponentType<{ bot: Bot; entry: BotToolApp; defaultOpen?: boolean }>
}

export { investmentCatalog as botAppCatalogPlugin } from '../../investment/bot-apps/InvestmentCatalog'
