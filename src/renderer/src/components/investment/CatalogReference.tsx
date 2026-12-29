import type { CatalogAsset } from '../../../../shared/asset-catalog'

export type Choice = { candidate: CatalogAsset; stale?: boolean; token?: string }

function loadAssetCatalog() {
  return import('../../../../shared/asset-catalog')
}

export async function searchLocalWatchCatalog(query: string): Promise<Choice[]> {
  const catalog = await loadAssetCatalog()
  return catalog.searchAssetCatalog(query, 12).map((candidate) => ({ candidate }))
}
