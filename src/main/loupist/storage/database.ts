import { ChartStore } from '../chart-store'
import { openProfileDatabase } from './profile-database'

export function connect(
  directory: string,
  purpose: 'profile' | 'journal' = 'profile'
): ReturnType<typeof openProfileDatabase> {
  return openProfileDatabase(directory, purpose === 'journal' ? 'journal' : { ChartStore })
}
