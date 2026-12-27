import type { ActivityBarItem } from './activity-bar-buttons'

type RightSidebarActivityVisibilityState = {
  hasProjectOverview?: boolean
  isFolder: boolean
  isFolderWorkspace: boolean
  /** The workspace runs on an SSH host (directly or through its managed server) or a paired server. */
  hasRemoteHost: boolean
  /** The workspace is a bot's home, whose page keeps only its own panels. */
  isBot: boolean
  /** The workspace is a bot group's home: members' workers attach to each bot's own home, so its folder panels are always empty. */
  isGroupHome?: boolean
  /** The focused native chat has started orchestration workers, which the Activity panel lists. */
  hasChatWorkers?: boolean
  /** True for non-Git folder research workspaces; hides empty dev chrome unless toggled on. */
  isPureResearchWorkspace?: boolean
  /** User explicitly opened a dev tool panel on a research workspace. */
  showDevTools?: boolean
}

export function getVisibleRightSidebarActivityItems(
  items: ActivityBarItem[],
  {
    hasProjectOverview = false,
    isFolder,
    isFolderWorkspace,
    hasRemoteHost,
    isBot,
    isGroupHome = false,
    hasChatWorkers = false,
    isPureResearchWorkspace = false,
    showDevTools = false
  }: RightSidebarActivityVisibilityState
): ActivityBarItem[] {
  if (isGroupHome) {
    // Plugin panels are app-wide. A group's own folder has no useful workspace panels.
    return items.filter((item) => item.botOnly || item.pluginKey)
  }
  if (isBot) {
    // A bot's own tabs lead; Files comes last.
    return [
      ...items.filter((item) => item.botOnly || item.botPageOnly),
      ...items.filter((item) => item.onBotPage)
    ]
  }
  const filtered = items.filter(
    (item) =>
      !item.botPageOnly &&
      !(isPureResearchWorkspace && !showDevTools && item.devToolOnly) &&
      (item.botOnly
        ? hasChatWorkers
        : (!item.gitOnly ||
            !isFolder ||
            ((isFolderWorkspace || hasProjectOverview) && item.id === 'source-control')) &&
          (!item.folderOnly || (isFolderWorkspace && !isGroupHome)) &&
          (!item.remoteHostOnly || hasRemoteHost))
  )
  // On Git/Quant workspaces, keep Explorer/Files as the leading default tab unless Source details is focused.
  if (!isPureResearchWorkspace) {
    const devLead = filtered.filter((item) => item.devToolOnly || item.id === 'vault')
    const research = filtered.filter((item) => !item.devToolOnly && item.id !== 'vault')
    return [...devLead, ...research]
  }
  return filtered
}
