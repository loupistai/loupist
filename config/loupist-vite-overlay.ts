import { createRequire } from 'node:module'
import type { UserConfig } from 'electron-vite'
import { hostEffects } from './build-plugins/host-entry-effects'
import { createMainCjsEntryShimPlugin } from './build-plugins/main-cjs-entry-shim'
import { createMainChunkBudgetGuardPlugin } from './build-plugins/main-chunk-budget-guard'
import { createMainChunkGrouping } from './build-plugins/main-chunk-groups'
import { createMainEnglishSourceGuardPlugin } from './build-plugins/main-english-source-guard'
import { createMainLocaleSubsetPlugin } from './build-plugins/main-locale-subset'
import { createPlainNodeEntryGuardPlugin } from './build-plugins/plain-node-entry-guard'
import { createProcessHostDevRebuildPlugin } from './build-plugins/process-host-dev-rebuild'
import { createSandboxedScriptBundlesPlugin } from './build-plugins/sandboxed-script-bundles'
import { createDarkBuildMarkerPlugin } from './build-plugins/dark-build-marker'
import { createInheritedOrcaIdentityFirstGuardPlugin } from './build-plugins/inherited-orca-identity-banner'
import { releaseTag } from './scripts/desktop-distribution/loupist-distribution.cjs'

const { buildIssuerIndex }: { buildIssuerIndex: () => string } = createRequire(import.meta.url)(
  './scripts/desktop-build/issuer-index.cjs'
)

const mainChunkGrouping = createMainChunkGrouping()

export const mainBuildPlugins = (
  target: 'standard' | 'mac-local',
  chunkGrouping = mainChunkGrouping
) => [
  chunkGrouping.plugin,
  createMainChunkBudgetGuardPlugin(),
  createPlainNodeEntryGuardPlugin(),
  createInheritedOrcaIdentityFirstGuardPlugin(),
  createMainCjsEntryShimPlugin(target),
  createProcessHostDevRebuildPlugin(),
  createDarkBuildMarkerPlugin(),
  createSandboxedScriptBundlesPlugin(),
  createMainLocaleSubsetPlugin(),
  createMainEnglishSourceGuardPlugin()
]

export function applyLoupistViteOverlay(
  config: UserConfig,
  chunkGrouping = mainChunkGrouping
): UserConfig {
  const orcaBuildIdentity = process.env.ORCA_BUILD_IDENTITY
  const official = orcaBuildIdentity === 'stable' || orcaBuildIdentity === 'rc'
  const mainConfig = config.main ?? {}
  const build = mainConfig.build ?? {}
  const rollupOptions = build.rollupOptions ?? {}
  return {
    ...config,
    main: {
      ...mainConfig,
      plugins: [hostEffects, ...(mainConfig.plugins ?? [])],
      build: {
        ...build,
        sourcemap: official || process.env.ORCA_MAIN_SOURCEMAPS === '1' ? 'hidden' : false,
        rollupOptions: {
          ...rollupOptions,
          plugins: mainBuildPlugins('standard', chunkGrouping)
        }
      },
      define: {
        LOUPIST_ISSUER_SHA256: JSON.stringify(buildIssuerIndex()),
        LOUPIST_UPDATE_REHEARSAL: JSON.stringify(process.env.LOUPIST_UPDATE_REHEARSAL === '1'),
        LOUPIST_MAC_LOCAL_BUILD: 'false',
        LOUPIST_RELEASE_TAG: JSON.stringify(releaseTag()),
        ...mainConfig.define
      }
    }
  }
}
