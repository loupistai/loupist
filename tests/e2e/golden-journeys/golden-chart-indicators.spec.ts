import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loupistAppData } from '../../../src/shared/app-lifecycle/identity/loupist-profile'
import { getOrcaElectronLaunchArgs } from '../desktop/electron-fixtures/electron-launch-args'
import { createElectronHomeIsolation } from '../desktop/electron-fixtures/electron-home-isolation'
import { closeElectronAppForE2E } from '../desktop/electron-fixtures/electron-process-shutdown'
import { expect, _electron as electron } from '@stablyai/playwright-test'
import { test } from '../desktop/electron-fixtures/orca-app'
import { waitForActiveWorktree } from '../desktop/renderer-probes/store'

// Loupist rejects inherited ORCA_E2E_* overrides and creates its own dev home.
test.use({
  seedTestRepo: false,
  electronApp: async ({ launchEnv }, provideFixture) => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'loupist-chart-'))
    const { env, isolatedHome } = createElectronHomeIsolation({
      inheritedEnv: Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^(path|systemroot|windir|temp|tmp|tmpdir|display|xauthority|wayland_display|xdg_runtime_dir|lang|shell|user|logname)$/i.test(
            key
          )
        )
      ),
      launchEnv,
      extraEnv: {},
      userDataDir
    })
    const profile = join(loupistAppData(process.platform, isolatedHome, env), 'loupist-dev')
    const app = await electron.launch({
      args: getOrcaElectronLaunchArgs(join(process.cwd(), 'out', 'main', 'index.js'), false),
      env: {
        ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('ORCA_E2E_'))),
        NODE_ENV: 'development',
        ORCA_BACKGROUND_LAUNCH: '1',
        LOUPIST_USER_DATA_PATH: profile
      }
    })
    try {
      expect(await app.evaluate(({ app }) => app.getPath('home'))).toBe(join(profile, 'home'))
      await provideFixture(app)
    } finally {
      await closeElectronAppForE2E(app, { cleanupDaemonsForUserDataDir: profile })
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

test('@golden adds multiple chart indicators and saves a previewed period', async ({
  orcaPage: page
}) => {
  await page.setViewportSize({ width: 1480, height: 990 })
  const workspace = await waitForActiveWorktree(page)
  await page.evaluate(async (id) => {
    await window.__store!.getState().updateSettings({ uiLanguage: 'en' })
    await window.api.assets!.chart({
      selector: `id:${id}`,
      objectId: 'Indicator fixture',
      command: {
        action: 'load',
        synthetic: true,
        source: 'Synthetic daily',
        tf: '1D',
        bars: Array.from({ length: 60 }, (_, i) => ({
          timestamp: Date.UTC(2026, 0, 1 + i),
          open: i + 1,
          close: i + 1,
          high: i + 2,
          low: i,
          volume: 100
        }))
      }
    })
  }, workspace)
  await page.getByText('Indicator fixture', { exact: true }).first().click()
  await page.getByRole('button', { name: /^Indicators/ }).click()
  const picker = page.getByRole('dialog')
  await picker.getByRole('button', { name: /^Momentum/ }).click()
  await expect(
    picker.getByRole('option', { name: /Relative Strength Index/ }).first()
  ).toBeVisible()
  await picker.getByRole('button', { name: /^Trend/ }).click()
  const search = picker.getByRole('combobox')
  await search.fill('이평')
  await picker.getByRole('option', { name: /Simple Moving Average/ }).click()
  await search.fill('BOLL')
  await picker.getByRole('option', { name: /Bollinger Bands/ }).click()
  await picker.getByRole('button', { name: /^On chart/ }).click()
  await expect(picker.getByRole('option', { name: /Bollinger Bands/ })).toBeVisible()
  await page.keyboard.press('Escape')
  const sma = page.locator('[data-study-id]').filter({ hasText: 'SMA' })
  await expect(sma).toContainText('50.5')
  await sma.getByRole('button', { name: 'SMA 20', exact: true }).click()
  await page.getByRole('spinbutton', { name: 'Length', exact: true }).fill('50')
  await expect(sma).toContainText('35.5')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(picker).toBeHidden()
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        const { state } = await window.api.assets!.chart({
          selector: `id:${id}`,
          objectId: 'Indicator fixture',
          command: { action: 'study-list' }
        })
        return state?.studies.find((study) => study.origin.type === 'SMA')?.params.length
      }, workspace)
    )
    .toBe(50)
})
