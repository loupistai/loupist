import type { InvestmentApp, InvestmentField } from './investment-apps'

// Missing optional fields return an empty string. Invalid input must never become an omission.
export function investmentFieldValue(
  app: InvestmentApp,
  field: InvestmentField,
  fields: Record<string, string>,
  orders: boolean
): string | undefined {
  const { key } = field
  let value = fields[key] ?? ''
  if (value.length > 4096) {
    return undefined
  }
  const stock = key === 'KIS_ACCOUNT' || key === 'KIWOOM_ACCOUNT'
  if (stock) {
    value = value.replace(/\s/g, '')
    if (key === 'KIS_ACCOUNT') {
      value = /^\d{8}$/.test(value) ? `${value}01` : value.replace(/^(\d{8})-(\d{2})$/, '$1$2')
    } else if (/^\d+(?:-\d+)+$/.test(value)) {
      value = value.replaceAll('-', '')
    }
  }
  if (!value) {
    const required = app.orders && (orders || (!stock && Object.values(fields).some(Boolean)))
    return field.optional && !required ? '' : undefined
  }
  return /^[!-~]+$/.test(value) && (!field.pattern || field.pattern.test(value)) ? value : undefined
}

export function hasBrokerAccount(app: InvestmentApp, fields: Record<string, string>) {
  return app.fields.every(
    ({ key, pattern }) => fields[key] && (!pattern || pattern.test(fields[key]))
  )
}
