import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import { electronViteConfig, mainBuildPlugins, mainChunkGrouping } from '../electron.vite.config'
import product from '../src/shared/app-lifecycle/identity/loupist-product.json'

export default defineConfig(({ command, mode }) => {
  const { main, preload, renderer } = electronViteConfig
  if (
    process.platform !== 'darwin' ||
    command !== 'build' ||
    mode !== 'production' ||
    product.nativeLaunchEnabled !== true ||
    product.globalCliEnabled !== true ||
    product.mobileCompanionEnabled !== false ||
    product.hostedServicesEnabled !== false ||
    product.orcaReleaseServicesEnabled !== false ||
    process.env.ORCA_BUILD_IDENTITY ||
    process.env.ORCA_POSTHOG_WRITE_KEY ||
    process.env.ORCA_DIAGNOSTICS_TOKEN_URL ||
    process.env.ORCA_LAYOUT_OWNER === 'main' ||
    process.env.ORCA_SIDEBAR_INPUTS === 'main' ||
    !main?.build?.rollupOptions ||
    !preload?.build ||
    !renderer?.build
  ) {
    throw new Error('The local Mac desktop requires a restricted, non-release production build')
  }

  const output = resolve('.cache/mac-local/out')
  // Force chunk-relative asset emission so moving out into app.asar preserves native paths.
  const publicDir = resolve('.cache/mac-local/empty-public')
  return {
    main: {
      ...main,
      publicDir,
      define: { ...main.define, LOUPIST_MAC_LOCAL_BUILD: 'true' },
      build: {
        ...main.build,
        outDir: resolve(output, 'main'),
        sourcemap: false,
        rollupOptions: {
          ...main.build.rollupOptions,
          plugins: mainBuildPlugins('mac-local', mainChunkGrouping)
        }
      }
    },
    preload: {
      ...preload,
      publicDir,
      build: { ...preload.build, outDir: resolve(output, 'preload') }
    },
    renderer: { ...renderer, build: { ...renderer.build, outDir: resolve(output, 'renderer') } }
  }
})
