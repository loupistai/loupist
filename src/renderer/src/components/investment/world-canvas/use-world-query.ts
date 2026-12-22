import { useMemo } from 'react'
import {
  buildWorldQueryRequest,
  INITIAL_WORLD_EXPLORER_STATE,
  type WorldExplorerState
} from './world-explorer-state'
import type { WorldQuery } from '../../../../../shared/loupist/world-query'
export function useWorldQuery(state: WorldExplorerState, searchText: string) {
  const { searchMode, grouping, activePath, community, focusEntity, timeSlice, customAsOfDate } =
    state
  const queryRequest: WorldQuery = useMemo(
    () =>
      buildWorldQueryRequest({
        ...INITIAL_WORLD_EXPLORER_STATE,
        searchText,
        searchMode,
        grouping,
        activePath,
        community,
        focusEntity,
        timeSlice,
        customAsOfDate
      }),
    [
      searchText,
      searchMode,
      grouping,
      activePath,
      community,
      focusEntity,
      timeSlice,
      customAsOfDate
    ]
  )
  return queryRequest
}
