import { openProfileDatabase } from '../storage/profile-database'
import { requireThat } from '../contract'

// The receipts worker serializes turns for one profile and retires the handle after its last turn.
let profile: { directory: string; connection: ReturnType<typeof openProfileDatabase> } | undefined

export function journalConnection(directory: string): ReturnType<typeof openProfileDatabase> {
  if (!profile) {
    profile = {
      directory,
      connection: openProfileDatabase(directory, 'journal').catch((error) => {
        profile = undefined
        throw error
      })
    }
  }
  requireThat(profile.directory === directory, 'denied')
  return profile.connection
}

export async function closeJournalConnection() {
  const active = profile
  profile = undefined
  if (active) {
    const db = await active.connection
    db.close()
  }
}
