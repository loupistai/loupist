import { configurationLifetime } from '../world/publisher'
import { createWorldProcessor } from '../processing/processor'

// Reading the sidebar queue must not load agent providers.
export const worldProcessor = createWorldProcessor(
  async (context, { preference, backgroundGrant }, mode) => {
    const { processingCapabilities } = await import('../processing/desktop')
    // Migrated manual grants pin the whole catalog until the user configures a model again.
    const selectedOnly = mode === 'selected' && (!preference || backgroundGrant)
    return processingCapabilities(context, mode === 'refresh', preference?.route, selectedOnly)
  },
  configurationLifetime
)
