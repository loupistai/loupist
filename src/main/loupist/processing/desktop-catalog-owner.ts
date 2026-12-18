import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { attachedCatalogLaunch } from '../../runtime/agent-session/model-catalog/structured-agent-model-catalog-wiring'
import { structuredAgentRuntimeMetadata } from '../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import { requireThat } from '../contract'
import { workspaceModelCatalogOwner } from '../desktop-knowledge-graph'
import type { WORLD_PROCESSING_AGENTS } from './orca-agent'

export async function resolveWorldCatalogSources(agent: (typeof WORLD_PROCESSING_AGENTS)[number]) {
  const host = getStructuredAgentSessionHost()
  let catalog = host?.deps.modelCatalog
  let sources = host ? await attachedCatalogLaunch(host) : null
  let stillCurrent = () => getStructuredAgentSessionHost() === host
  if (!catalog || !sources) {
    const owner = await workspaceModelCatalogOwner()
    const coldSources = owner?.catalogLaunchSources?.()
    if (owner?.modelCatalog && coldSources) {
      catalog = owner.modelCatalog
      sources = coldSources
      stillCurrent = () => owner.isActive()
    }
  }
  requireThat(catalog && sources, 'unavailable')
  if (agent === 'pi') {
    requireThat(
      host ? host.deps.agents.definition(agent) : structuredAgentRuntimeMetadata(agent)?.definition,
      'unavailable'
    )
  }
  return { catalog, sources, stillCurrent }
}
