import { useId } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import {
  averageType,
  averageTypes,
  changeAverage,
  instanceSpec,
  plotStyle,
  type StudyInstance,
  type InputDef,
  type StudyValue
} from '../../../../shared/chart-compute'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Switch } from '../ui/switch'
import { fieldLabel, invalidNumber } from './chart-studies'
import { PlotColor } from './ChartStudyStyle'

function StudyInput({
  def,
  script,
  value,
  change,
  compact = false
}: {
  compact?: boolean
  def: InputDef
  script: boolean
  value: StudyValue
  change: (next: StudyValue) => void
}) {
  const t = useTranslate()
  const id = useId()
  return (
    <div
      className={compact ? 'min-w-0 flex-1 space-y-1' : 'flex items-center justify-between gap-3'}
    >
      <div className="min-w-0 space-y-0.5 wrap-anywhere">
        <Label htmlFor={id} variant="dialog-field">
          {script ? def.label : fieldLabel(t, def.label)}
        </Label>
        {def.tooltip && <p className="text-xs text-muted-foreground">{def.tooltip}</p>}
      </div>
      {def.type === 'bool' ? (
        <Switch id={id} checked={value === true} onCheckedChange={change} />
      ) : def.type === 'color' ? (
        <Input
          id={id}
          density="compact"
          className="w-16 shrink-0"
          type="color"
          value={String(value)}
          onChange={(e) => change(e.currentTarget.value)}
        />
      ) : def.type === 'string' && !def.options ? (
        <Input
          id={id}
          className="h-8 w-36 shrink-0"
          maxLength={64}
          value={String(value)}
          onChange={(e) => change(e.currentTarget.value)}
        />
      ) : def.options ? (
        <Select value={String(value)} onValueChange={change}>
          <SelectTrigger id={id} size="sm" className={compact ? 'w-full' : 'w-40'}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {def.options.map((option) => (
              <SelectItem key={option} value={option}>
                {script && def.type !== 'source' ? option : fieldLabel(t, option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input
          id={id}
          variant="code"
          className={compact ? 'h-8 w-full tabular-nums' : 'h-8 w-40 tabular-nums'}
          type="number"
          onFocus={(e) => e.currentTarget.select()}
          value={typeof value === 'number' && Number.isFinite(value) ? value : ''}
          min={def.min}
          max={def.max}
          step={def.step}
          aria-invalid={invalidNumber(def, value)}
          onChange={(e) => change(e.currentTarget.valueAsNumber)}
        />
      )}
    </div>
  )
}

export function StudyInputs({
  draft,
  single,
  change
}: {
  draft: StudyInstance
  single: boolean
  change: (next: StudyInstance, debounce?: boolean) => void
}) {
  const t = useTranslate()
  const spec = instanceSpec(draft)
  const input = (def: InputDef, compact = false) => (
    <StudyInput
      key={def.key}
      def={def}
      compact={compact}
      script={spec.type === 'SCRIPT'}
      value={draft.params[def.key]}
      change={(next) =>
        change(
          { ...draft, params: { ...draft.params, [def.key]: next } },
          def.type === 'int' || def.type === 'float' || !def.options
        )
      }
    />
  )
  if (spec.type === 'MA_RIBBON' || spec.type === 'ALLIGATOR') {
    const common = spec.inputs.filter((d) => d.key === 'source' || d.key === 'offset')
    const pairs = spec.inputs.filter((d) => !common.includes(d))
    return (
      <>
        {common.map((def) => input(def))}
        {spec.plots.map((plot, i) => {
          const style = plotStyle(draft, plot)
          const label = fieldLabel(t, plot.label)
          const update = (patch: StudyInstance['styles'][string]) =>
            change({
              ...draft,
              styles: { ...draft.styles, [plot.key]: { ...draft.styles[plot.key], ...patch } }
            })
          return (
            <div key={plot.key} className="flex items-end gap-3 border-t pt-2">
              <div className="flex h-8 shrink-0 items-center gap-1">
                <Switch
                  checked={style.visible}
                  aria-label={label}
                  onCheckedChange={(visible) => update({ visible })}
                />
                <PlotColor
                  label={t('investment.study.plotColor', '{{plot}} color', { plot: label })}
                  value={style.color}
                  onChange={(color) => update({ color })}
                />
              </div>
              {input(pairs[2 * i], true)}
              {input(pairs[2 * i + 1], true)}
            </div>
          )
        })}
      </>
    )
  }
  return (
    <>
      {spec.inputs.map((def, i) => (
        <div key={def.key} className="space-y-2">
          {def.group && def.group !== spec.inputs[i - 1]?.group && (
            <h4 className="text-xs font-medium wrap-anywhere">{def.group}</h4>
          )}
          {input(def)}
          {def.key === 'length' &&
            single &&
            averageType(spec.type) &&
            !draft.params.length2 &&
            !draft.params.length3 && (
              <StudyInput
                def={{
                  key: 'method',
                  type: 'string',
                  label: 'Method',
                  default: spec.type,
                  options: averageTypes
                }}
                value={spec.type}
                script={false}
                change={(value) => {
                  const type = averageType(String(value))
                  if (type) {
                    change(changeAverage(draft, type))
                  }
                }}
              />
            )}
        </div>
      ))}
    </>
  )
}
