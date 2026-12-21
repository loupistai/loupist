export function adjusted({
  metric,
  basis = '',
  measurementScope,
  scope
}: {
  metric: string
  basis?: string
  measurementScope?: string
  scope?: string
}) {
  if (
    measurementScope?.trim().toLowerCase() === 'macro' ||
    scope?.trim().toLowerCase() === 'macro' ||
    /^(?:n?s\.?\s*a\.?(?:ar)?|wda)$/i.test(basis.trim()) ||
    /seasonal|calendar|working[-_ ]?day|trading[-_ ]?day|계절|달력|영업일|季節|季节|暦|日历|saison|estacional|sazonal|kalender/i.test(
      basis
    )
  ) {
    return false
  }
  return (
    /^(adjusted|non-gaap):/.test(metric) ||
    /non[-_ ]?gaap|adjusted|조정|調整後|调整后|ajustado|bereinigt|ajusté/i.test(basis)
  )
}
