import { isolatedDesktop } from './mac-local-build'

export function strictLocalProfile(): boolean {
  return isolatedDesktop
}
