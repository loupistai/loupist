import { lazy, Suspense, useMemo, useState } from 'react'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { chartCoverage, type BoundChart, type ChartView } from '../../../../shared/chart'
import type { StudyInstance } from '../../../../shared/chart-compute'
import type { InvestmentModel } from './investment-context'
import { useChartReadout, type RunChart } from './chart-studies'
import { useChartScriptEditor, type ChartScriptTarget } from './chart-script-editor'

const ScriptEditor = lazy(() => import('./ChartScriptEditor'))
const StudyPicker = lazy(() => import('./ChartStudyPicker'))
const StudySettings = lazy(() => import('./ChartStudySettings'))

export function useStudyPanels({
  model,
  symbol,
  pinned,
  view,
  state,
  run
}: {
  model: InvestmentModel
  symbol: string
  pinned?: string
  view?: ChartView
  state?: BoundChart
  run: RunChart
}) {
  const { workspace } = model.scope
  const [picker, setPicker] = useState(false)
  const scriptScope = JSON.stringify([workspace, symbol, state?.scopeKey, pinned])
  const { openScript, drawer } = useChartScriptEditor(scriptScope)
  const editScript = useLatestHandler((target: ChartScriptTarget) => {
    setPicker(false)
    openScript(target)
  })
  const [editing, setEditing] = useState<{ study: StudyInstance; layoutRevision: number }>()
  const [preview, setPreview] = useState<StudyInstance>()
  const data = useMemo(() => {
    if (!view || !preview || editing?.layoutRevision !== view.layoutRevision) {
      return view
    }
    return { ...view, studies: view.studies.map((s) => (s.id === preview.id ? preview : s)) }
  }, [editing, view, preview])
  const readout = useChartReadout(data)
  const edit = useLatestHandler((study: StudyInstance) => {
    if (data) {
      setPicker(false)
      setEditing({ study, layoutRevision: data.layoutRevision })
    }
  })

  const layoutRevision = view?.layoutRevision ?? 0
  const { candles, volume } = useMemo(
    () => data?.coverage ?? chartCoverage(data?.bars ?? []),
    [data?.bars, data?.coverage]
  )
  const coverage = useMemo(() => ({ candles, volume }), [candles, volume])
  const dialogs = state && !pinned && (picker || editing) && (
    <Suspense fallback={null}>
      {picker && (
        <StudyPicker
          state={state}
          coverage={coverage}
          run={run}
          edit={edit}
          editScript={editScript}
          close={() => setPicker(false)}
          initialTab="all"
        />
      )}
      {editing && (
        <StudySettings
          {...editing}
          workspace={workspace}
          chartId={
            model.scope.kind === 'project' && model.scope.host === 'local'
              ? state.objectRef.id
              : undefined
          }
          timeframe={state.sample ? undefined : state.tf}
          signalLink={state.signalLinks?.find((link) => link.studyId === editing.study.id)}
          coverage={coverage}
          stale={editing.layoutRevision !== layoutRevision}
          run={run}
          preview={setPreview}
          close={() => {
            setEditing(undefined)
            setPreview(undefined)
          }}
        />
      )}
    </Suspense>
  )
  const attached = drawer ? data?.studies.find((s) => s.id === drawer.panel.target.id) : undefined
  const editor = drawer && !pinned && (
    <Suspense fallback={null}>
      <ScriptEditor
        key={scriptScope}
        {...drawer}
        model={model}
        symbol={symbol}
        store={readout.store}
        revision={data?.revision}
        attachedVersion={
          attached?.origin.kind === 'script' ? attached.origin.versionHash : undefined
        }
        layoutRevision={layoutRevision}
        run={run}
      />
    </Suspense>
  )
  return {
    data,
    readout,
    edit,
    editScript,
    openPicker: () => setPicker(true),
    dialogs,
    editor,
    coverage
  }
}
