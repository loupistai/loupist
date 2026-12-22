import { dialog } from 'electron'
import { translateMain } from '../i18n/main-i18n'
import { requireReviewWindow } from './review-window'
import { managedServer } from './program-connection'
import type { Approve } from './program-controls'

export const approveProgram =
  (sender: Electron.WebContents): Approve =>
  async (p, autoStart, signal) => {
    const result = await dialog.showMessageBox(requireReviewWindow(sender), {
      signal,
      type: 'warning',
      message: p.background
        ? translateMain(
            'investment.programs.confirmBackground',
            'Run this program after quitting Loupist and at login?'
          )
        : autoStart
          ? translateMain(
              'investment.programs.confirmAutoStart',
              'Allow this code to start whenever Loupist launches?'
            )
          : p.status === 'modified'
            ? translateMain(
                'investment.programs.confirmModified',
                'Approve the changed code and run this program?'
              )
            : translateMain(
                'investment.programs.confirmCommand',
                'Allow this program to run even if its dependencies change?'
              ),
      buttons: [
        translateMain('investment.programs.cancelRun', 'Cancel'),
        translateMain('investment.programs.allowRun', 'Approve')
      ],
      cancelId: 0,
      defaultId: 0,
      detail: [
        JSON.stringify([p.command, ...p.args]),
        p.cwd,
        p.schedule,
        p.file,
        p.connection?.name,
        ...Object.values(p.connection?.writes ?? {}).map((route) => {
          const access =
            'chart' in route
              ? translateMain('investment.programs.writeChart', 'Update chart prices')
              : route.marksOnly
                ? translateMain('investment.programs.writeMarks', 'Update valuations only')
                : translateMain(
                    'investment.programs.writePositions',
                    'Sync all holdings, including removals'
                  )
          return [access, JSON.stringify('chart' in route ? route.chart : route.book)].join(' · ')
        }),
        p.connection?.writes
          ? translateMain(
              'investment.programs.outputRisk',
              'These limits apply to data received through this connection. The program still has your operating system permissions.'
            )
          : undefined,
        managedServer(p)
          ? translateMain(
              'investment.programs.serverRisk',
              'This connection can start, check and stop the program on the server. Closing Loupist disconnects it unless background operation is enabled. The server may keep running.'
            )
          : undefined,
        p.background
          ? translateMain(
              'investment.programs.backgroundRisk',
              'Starts now, continues in the background and resumes after login. Failed continuous programs may restart up to five times. Make sure repeating work is safe.'
            )
          : undefined,
        autoStart
          ? translateMain(
              'investment.programs.autoStartRisk',
              'Loupist checks approved files before starting. Imported dependencies can change. Stop pauses future launches until you resume. Turn off auto-start to revoke approval.'
            )
          : translateMain(
              'investment.programs.commandRisk',
              'Loupist checks known local files before scheduled runs. Commands found on PATH, package scripts and dependencies can change without another prompt. Approval continues until you stop the program.'
            )
      ]
        .filter(Boolean)
        .join('\n')
    })
    return result.response === 1
  }
