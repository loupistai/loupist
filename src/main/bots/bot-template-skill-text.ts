// Our own SKILL.md for each template skill, written into a template bot's home.
import type { BotTemplateSkill } from '../../shared/bots/bot-templates'
import { SKILL as earningsFilingDiff } from './bot-template-skills/earnings-filing-diff'
import { SKILL as redTeamKillSwitch } from './bot-template-skills/red-team-kill-switch'
import { SKILL as morningDeskBrief } from './bot-template-skills/morning-desk-brief'
import { SKILL as thesisAndForecasts } from './bot-template-skills/thesis-and-forecasts'
import { SKILL as supplyChainGraph } from './bot-template-skills/supply-chain-graph'
import { SKILL as macroRevisionWatch } from './bot-template-skills/macro-revision-watch'
import { SKILL as chartScriptLab } from './bot-template-skills/chart-script-lab'
import { SKILL as cryptoVenueOnchain } from './bot-template-skills/crypto-venue-onchain'
import { SKILL as watchlistSignalScout } from './bot-template-skills/watchlist-signal-scout'
import { SKILL as portfolioThesisReview } from './bot-template-skills/portfolio-thesis-review'
import { SKILL as riskExposureXray } from './bot-template-skills/risk-exposure-xray'
import { SKILL as quantRuleTest } from './bot-template-skills/quant-rule-test'
import { SKILL as bugReproduction } from './bot-template-skills/bug-reproduction'
import { SKILL as ciFailureTriage } from './bot-template-skills/ci-failure-triage'
import { SKILL as dependencyUpgrade } from './bot-template-skills/dependency-upgrade'
import { SKILL as feedbackThemes } from './bot-template-skills/feedback-themes'
import { SKILL as incidentTimeline } from './bot-template-skills/incident-timeline'
import { SKILL as issueTriage } from './bot-template-skills/issue-triage'
import { SKILL as prReviewChecklist } from './bot-template-skills/pr-review-checklist'
import { SKILL as releaseNotesStyle } from './bot-template-skills/release-notes-style'
import { SKILL as releaseReadiness } from './bot-template-skills/release-readiness'
import { SKILL as securityChecklist } from './bot-template-skills/security-checklist'
import { SKILL as specFormat } from './bot-template-skills/spec-format'
import { SKILL as statusBrief } from './bot-template-skills/status-brief'
import { SKILL as workspaceHygiene } from './bot-template-skills/workspace-hygiene'

export const BOT_TEMPLATE_SKILL_TEXT: Record<BotTemplateSkill, string> = {
  'earnings-filing-diff': earningsFilingDiff,
  'red-team-kill-switch': redTeamKillSwitch,
  'morning-desk-brief': morningDeskBrief,
  'thesis-and-forecasts': thesisAndForecasts,
  'supply-chain-graph': supplyChainGraph,
  'macro-revision-watch': macroRevisionWatch,
  'chart-script-lab': chartScriptLab,
  'crypto-venue-onchain': cryptoVenueOnchain,
  'watchlist-signal-scout': watchlistSignalScout,
  'portfolio-thesis-review': portfolioThesisReview,
  'risk-exposure-xray': riskExposureXray,
  'quant-rule-test': quantRuleTest,
  'bug-reproduction': bugReproduction,
  'ci-failure-triage': ciFailureTriage,
  'dependency-upgrade': dependencyUpgrade,
  'feedback-themes': feedbackThemes,
  'incident-timeline': incidentTimeline,
  'issue-triage': issueTriage,
  'pr-review-checklist': prReviewChecklist,
  'release-notes-style': releaseNotesStyle,
  'release-readiness': releaseReadiness,
  'security-checklist': securityChecklist,
  'spec-format': specFormat,
  'status-brief': statusBrief,
  'workspace-hygiene': workspaceHygiene
}
