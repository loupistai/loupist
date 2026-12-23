import React, { useId } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { InvestmentApp, InvestmentField } from '../../../../../shared/loupist/investment-apps'

function fieldName(key: string, t: Translate): string {
  if (key === 'SEC_CONTACT') {
    return t('investment.apps.contact', 'Contact email sent to the SEC')
  }
  if (key === 'TOSS_ACCOUNT') {
    return t('investment.apps.tossAccount', 'Account sequence number')
  }
  if (key.endsWith('_ACCOUNT')) {
    return t('investment.apps.account', 'Account number')
  }
  if (key.endsWith('_APP_KEY')) {
    return t('investment.apps.appKey', 'App key')
  }
  if (key.endsWith('_ACCESS_KEY')) {
    return t('investment.apps.accessKey', 'Access key')
  }
  if (key.endsWith('_CLIENT_ID')) {
    return t('investment.apps.clientId', 'Client ID')
  }
  if (key.endsWith('_CLIENT_SECRET')) {
    return t('investment.apps.clientSecret', 'Client secret')
  }
  if (key.endsWith('_APP_SECRET')) {
    return t('investment.apps.appSecret', 'App secret')
  }
  if (key.endsWith('_SECRET_KEY')) {
    return t('investment.apps.secret', 'Secret key')
  }
  return t('investment.apps.key', 'API key')
}

function fieldHint(key: string, t: Translate): string | null {
  switch (key) {
    case 'DART_API_KEY':
      return t('investment.apps.dartHint', '40 letters or digits')
    case 'FRED_API_KEY':
      return t('investment.apps.fredHint', '32 lowercase letters or digits')
    case 'SEC_CONTACT':
      return 'name@example.com'
    case 'TOSS_ACCOUNT':
      return t(
        'investment.apps.tossHint',
        'Toss verifies holdings access using the account sequence (accountSeq), even for quotes.'
      )
    case 'KIS_ACCOUNT':
    case 'KIWOOM_ACCOUNT':
      return t('investment.apps.accountHint', '10 digits without dashes')
    default:
      return null
  }
}

export type FieldValues = Record<string, string>

function validValue(field: InvestmentField, value: string): boolean {
  return /^[!-~]{1,4096}$/.test(value) && (!field.pattern || field.pattern.test(value))
}

export function fieldsValid(app: InvestmentApp, fields: FieldValues, orders: boolean): boolean {
  const needAccount = app.orders && (orders || Object.values(fields).some(Boolean))
  return app.fields.every((field) => {
    const value = fields[field.key] ?? ''
    return value ? validValue(field, value) : field.optional && !needAccount
  })
}

export function InvestmentFields({
  app,
  fields,
  onField
}: {
  app: InvestmentApp
  fields: FieldValues
  onField: (key: string, value: string) => void
}): React.JSX.Element {
  const prefix = useId()
  const t = useTranslate()
  return (
    <>
      {app.fields.map((field, index) => {
        const { key, optional, visible } = field
        const id = `${prefix}-${index}`
        const value = fields[key] ?? ''
        if (key === 'COINGECKO_PRO') {
          return (
            <div key={key} className="flex items-center justify-between gap-3">
              <Label htmlFor={id}>{t('investment.apps.coinGeckoPro', 'Use CoinGecko Pro')}</Label>
              <Switch
                id={id}
                checked={value === 'true'}
                onCheckedChange={(checked) => onField(key, checked ? 'true' : '')}
              />
            </div>
          )
        }
        const invalid = Boolean(value) && !validValue(field, value)
        const hint =
          fieldHint(key, t) ??
          (invalid ? t('investment.apps.invalid', 'Check the format and remove spaces.') : null)
        const account = key.endsWith('_ACCOUNT')
        return (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={id}>
              {fieldName(key, t)}
              {optional ? (
                <span className="text-xs font-normal text-muted-foreground">
                  {t('investment.apps.optional', 'Optional')}
                </span>
              ) : null}
            </Label>
            <Input
              id={id}
              type={!visible ? 'password' : key === 'SEC_CONTACT' ? 'email' : 'text'}
              inputMode={account ? 'numeric' : undefined}
              autoFocus={index === 0}
              spellCheck={false}
              autoComplete="off"
              value={value}
              aria-invalid={invalid}
              aria-describedby={hint ? `${id}-hint` : undefined}
              onChange={(event) => onField(key, event.target.value)}
            />
            {hint ? (
              <p id={`${id}-hint`} className="text-xs text-muted-foreground">
                {hint}
              </p>
            ) : null}
          </div>
        )
      })}
    </>
  )
}
