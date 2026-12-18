import { UpgradeError } from '../../../shared/loupist/upgrade/compatibility'
import { requireCurrentRoot } from '../../../shared/loupist/upgrade/inventory'
import { RuntimeClientError } from '../connection/types'

export function checkUpgrade(root: string): string {
  try {
    requireCurrentRoot(root)
    return root
  } catch (error) {
    if (error instanceof UpgradeError) {
      throw new RuntimeClientError(error.code, error.message, { requestSent: false })
    }
    throw error
  }
}
