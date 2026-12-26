import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { mergeLocaleCatalogs } from '../../../../src/shared/i18n/catalog-merge.ts'

export async function loadEnglishCatalogPair({
  localesDir,
  overlayLocalesDir,
  readCatalogFile,
  reportDottedCatalogKeys
}) {
  const catalogPath = path.join(localesDir, 'en.json')
  const overlayCatalogPath = overlayLocalesDir ? path.join(overlayLocalesDir, 'en.json') : null
  const baseCatalog = await readCatalogFile(catalogPath)
  if (baseCatalog === undefined) {
    return null
  }
  const overlayCatalog =
    overlayCatalogPath && existsSync(overlayCatalogPath)
      ? await readCatalogFile(overlayCatalogPath)
      : {}
  if (overlayCatalog === undefined || reportDottedCatalogKeys('en.json', baseCatalog) !== 0) {
    return null
  }
  if (
    overlayCatalogPath &&
    reportDottedCatalogKeys('loupist-locales/en.json', overlayCatalog) !== 0
  ) {
    return null
  }
  return {
    catalogPath,
    overlayCatalogPath,
    baseCatalog,
    overlayCatalog,
    catalog: mergeLocaleCatalogs(baseCatalog, overlayCatalog)
  }
}

export async function writeMissingEnglishEntries({
  catalogPath,
  overlayCatalogPath,
  baseCatalog,
  overlayCatalog,
  missing,
  applyMissingEnglishEntries
}) {
  const targetCatalog = overlayCatalogPath ? overlayCatalog : baseCatalog
  const targetPath = overlayCatalogPath ?? catalogPath
  const added = applyMissingEnglishEntries(targetCatalog, missing)
  await fs.writeFile(targetPath, `${JSON.stringify(targetCatalog, null, 2)}\n`, 'utf8')
  const merged = overlayCatalogPath
    ? mergeLocaleCatalogs(baseCatalog, targetCatalog)
    : targetCatalog
  console.log(
    `Added ${added} missing localization key(s) to ${overlayCatalogPath ? 'loupist-locales/en.json' : 'en.json'}.`
  )
  return merged
}

export async function loadMergedLocaleCatalog({
  fileName,
  localesDir,
  overlayLocalesDir,
  surface,
  fix,
  readCatalogFile,
  reportDottedCatalogKeys,
  syncLocalePluralForms
}) {
  const localeCatalogPath = path.join(localesDir, fileName)
  const overlayLocalePath = overlayLocalesDir ? path.join(overlayLocalesDir, fileName) : null
  const baseLocaleCatalog = await readCatalogFile(localeCatalogPath)
  if (
    baseLocaleCatalog === undefined ||
    reportDottedCatalogKeys(fileName, baseLocaleCatalog) !== 0
  ) {
    return null
  }
  let overlayLocaleCatalog =
    overlayLocalePath && existsSync(overlayLocalePath)
      ? await readCatalogFile(overlayLocalePath)
      : {}
  if (
    overlayLocaleCatalog === undefined ||
    (overlayLocalePath &&
      reportDottedCatalogKeys(`loupist-locales/${fileName}`, overlayLocaleCatalog) !== 0)
  ) {
    return null
  }
  if (surface.fillsPluralForms) {
    const targetPath =
      overlayLocalePath && existsSync(overlayLocalePath) ? overlayLocalePath : localeCatalogPath
    const targetCatalog =
      targetPath === overlayLocalePath ? overlayLocaleCatalog : baseLocaleCatalog
    const plural = await syncLocalePluralForms(targetPath, targetCatalog, fix)
    if (!plural.ok) {
      console.error(`Run \`${surface.syncCatalogCommand}\` to copy them from each \`_other\` form.`)
      return null
    }
    if (targetPath === overlayLocalePath) {
      overlayLocaleCatalog = plural.catalog
    }
  }
  return mergeLocaleCatalogs(baseLocaleCatalog, overlayLocaleCatalog)
}

export let pluginCatalogExitCode = 0

export async function maybeReportPluginCatalogs(root, catalog, options, reportPluginCatalog) {
  const pluginCatalogs = options.pluginCatalogs ?? []
  if (pluginCatalogs.length === 0) {
    return false
  }
  if (options.fix) {
    console.error('--fix cannot be combined with --plugin-catalog')
    pluginCatalogExitCode = 1
    return true
  }
  for (const pluginCatalogPath of pluginCatalogs) {
    const result = await reportPluginCatalog(root, catalog, pluginCatalogPath)
    if (result !== 0) {
      pluginCatalogExitCode = result
      return true
    }
  }
  pluginCatalogExitCode = 0
  return true
}
