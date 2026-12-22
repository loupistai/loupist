import product from '../../../shared/app-lifecycle/identity/loupist-product.json'

// Native menus may precede the first window. Registration lets a click run the deferred setup itself.
let registration = product.orcaReleaseServicesEnabled ? Promise.withResolvers<void>() : null

export function pendingUpdaterSetupRegistration(): Promise<void> | null {
  return registration?.promise ?? null
}

export function markUpdaterSetupRegistered(): void {
  registration?.resolve()
  registration = null
}
