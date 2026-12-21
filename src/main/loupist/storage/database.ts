import { openProfileDatabase } from './profile-database'

export async function connect(
  directory: string,
  purpose: 'profile' | 'journal' = 'profile'
): ReturnType<typeof openProfileDatabase> {
  return openProfileDatabase(
    directory,
    purpose === 'journal' ? 'journal' : await import('../chart-store')
  )
}
