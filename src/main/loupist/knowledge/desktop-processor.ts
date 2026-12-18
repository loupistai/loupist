import { configurationLifetime } from '../world/publisher'
import { createWorldProcessor } from '../processing/processor'

// Reading the sidebar queue must not load agent providers.
export const worldProcessor = createWorldProcessor(async (context, refresh, route) => {
  const { processingCapabilities } = await import('../processing/desktop')
  return processingCapabilities(context, refresh, route)
}, configurationLifetime)
