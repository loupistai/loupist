import type { BigIntStats } from 'node:fs'
import { verify } from './compatibility'

// The host claims the profile before dispatch, even before the Knowledge file exists.
// Separate maintenance workers are fenced by profile-state admission.
const claims = new Set<string>()

function identity(profile: BigIntStats) {
  verify(profile.isDirectory() && profile.ino !== 0n)
  return `${profile.dev}:${profile.ino}`
}

export function claimKnowledgeProfile(profile: BigIntStats) {
  const key = identity(profile)
  verify(!claims.has(key))
  claims.add(key)
  return () => claims.delete(key)
}

export function isKnowledgeProfileClaimed(profile: BigIntStats) {
  return claims.has(identity(profile))
}
