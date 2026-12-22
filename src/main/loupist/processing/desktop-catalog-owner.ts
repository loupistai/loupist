import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { attachedCatalogLaunch } from '../../runtime/agent-session/model-catalog/structured-agent-model-catalog-wiring'
import { structuredAgentRuntimeMetadata } from '../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import { requireThat } from '../contract'
import { workspaceModelCatalogOwner } from '../desktop-knowledge-graph'

export async function resolveWorldCatalogSources() {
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
  const supportsPi = () =>
    Boolean(
      host ? host.deps.agents.definition('pi') : structuredAgentRuntimeMetadata('pi')?.definition
    )
  return { catalog, sources, stillCurrent, supportsPi }
}
