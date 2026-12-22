import product from '../../shared/app-lifecycle/identity/loupist-product.json'

export function strictLocalProfile(): boolean {
  return product.strictLocalProfiles
}
