import { requireThat } from '../contract'
import { openProfileDatabase } from './profile-database'

export async function connect(
  directory: string,
  purpose: 'profile' | 'journal' | 'worker' = 'profile'
): ReturnType<typeof openProfileDatabase> {
  return openProfileDatabase(
    directory,
    purpose === 'journal' ? 'journal' : await import('../chart-store'),
    purpose !== 'profile'
  )
}

// The profile worker serializes turns for one profile and retires the handle after its last turn.
let profile: { directory: string; connection: ReturnType<typeof openProfileDatabase> } | undefined

export function profileConnection(
  directory: string,
  charts = false
): ReturnType<typeof openProfileDatabase> {
  if (!profile) {
    profile = {
      directory,
      connection: connect(directory, charts ? 'worker' : 'journal').catch((error) => {
        profile = undefined
        throw error
      })
    }
  }
  requireThat(profile.directory === directory, 'denied')
  return profile.connection
}

export async function closeProfileConnection() {
  const active = profile
  profile = undefined
  if (active) {
    const db = await active.connection
    db.close()
  }
}
