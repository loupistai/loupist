import React, { useId, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { McpServer } from '../../../../../shared/mcp-servers/mcp-servers'
import type { InvestmentApp, InvestmentField } from '../../../../../shared/loupist/investment-apps'
import { investmentFieldValue } from '../../../../../shared/loupist/investment-fields'

function fieldName({ key, input, account }: InvestmentField, t: Translate): string {
  if (input === 'email') {
    return t('investment.apps.contact', 'Contact email sent to the SEC')
  }
  if (account === 'sequence') {
    return t('investment.apps.tossAccount', 'Account sequence number')
  }
  if (account) {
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

function fieldHint(field: InvestmentField, t: Translate): string | null {
  switch (field.hint ?? field.input ?? field.account) {
    case 'key40':
      return t('investment.apps.dartHint', '40 letters or digits')
    case 'lower32':
      return t('investment.apps.fredHint', '32 lowercase letters or digits')
    case 'sign-in':
      return t('investment.apps.signInInstead', 'Leave blank to sign in through your browser.')
    case 'email':
      return 'name@example.com'
    case 'sequence':
      return t(
        'investment.apps.tossHint',
        'Leave blank for quotes only. For holdings and orders, enter the account sequence (accountSeq).'
      )
    case 'default-suffix':
      return t(
        'investment.apps.kisAccountHint',
        'Leave blank for quotes only. For balances and orders, enter 8 digits (we add 01) or 10 digits, such as 50123456-01.'
      )
    case 'ten-digits':
      return t(
        'investment.apps.accountHint',
        'Leave blank for quotes only. For balances and orders, enter the 10 digits linked to your key, with or without dashes.'
      )
    case 'toggle':
    case undefined:
      return null
  }
}

type FieldValues = Record<string, string>

export function useInvestmentFields(app: InvestmentApp | undefined, previous?: McpServer) {
  const meta = previous?.managed?.meta
  const revision = meta?.revision
  const editable = previous && typeof revision === 'string' && !previous.keyMissing
  const account = app?.fields.find((field) => field.account)
  const savedAccount = !!(editable && account && meta?.account)
  const savedKeys = !!(
    editable &&
    meta?.auth !== 'oauth' &&
    app?.fields.some((f) => !f.visible && (!f.optional || meta?.account))
  )
  const [keepKeys, setKeepKeys] = useState(savedKeys)
  const [keepAccount, setKeepAccount] = useState(savedAccount)
  const toggle = app?.fields.find((field) => field.input === 'toggle')
  const enabled = meta?.auth === 'oauth'
  const [values, setValues] = useState<FieldValues>(
    toggle && enabled ? { [toggle.key]: 'true' } : {}
  )
  const fields =
    app?.fields.filter((f) => (f.visible ? !keepAccount || f !== account : !keepKeys)) ?? []
  const input: FieldValues = Object.fromEntries(
    fields.flatMap(({ key }) => (values[key] ? [[key, values[key]]] : []))
  )
  const options =
    previous && typeof revision === 'string'
      ? { editId: previous.id, revision, keepKeys, keepAccount }
      : undefined
  const changed =
    savedKeys !== keepKeys ||
    savedAccount !== keepAccount ||
    (toggle && enabled !== !!input[toggle.key]) ||
    Object.keys(input).some((key) => key !== toggle?.key)
  const canRotate = app?.orders
    ? keepAccount && (!app.broker.accountScopeKey || (savedKeys && keepKeys))
    : !app?.alternate ||
      (app.alternate.oauth
        ? !input[app.alternate.field]
        : !!((savedKeys && keepKeys) || input[app.alternate.field]))
  return {
    canRotate,
    fields,
    input,
    setValues,
    options,
    changed,
    keepAccount,
    keys: savedKeys ? { checked: keepKeys, set: setKeepKeys } : undefined,
    account: savedAccount ? { checked: keepAccount, set: setKeepAccount } : undefined
  }
}

export function SavedFields({
  edit,
  onChange
}: {
  edit: ReturnType<typeof useInvestmentFields>
  onChange: () => void
}) {
  const t = useTranslate()
  const id = useId()
  return (
    <>
      {(['keys', 'account'] as const).map((name) => {
        const option = edit[name]
        if (!option) {
          return null
        }
        return (
          <div key={name} className="flex items-center justify-between gap-3">
            <Label htmlFor={id + name}>
              {name === 'keys'
                ? t('investment.apps.keepKeys', 'Use saved keys')
                : t('investment.apps.keepAccount', 'Use saved account')}
            </Label>
            <Switch
              id={id + name}
              checked={option.checked}
              onCheckedChange={(next) => {
                option.set(next)
                onChange()
              }}
            />
          </div>
        )
      })}
    </>
  )
}

export function fieldsValid(app: InvestmentApp, fields: FieldValues, orders: boolean): boolean {
  return app.fields.every((field) => investmentFieldValue(app, field, fields, orders) !== undefined)
}

export function InvestmentFields({
  app,
  fields,
  orders,
  onField
}: {
  app: InvestmentApp
  fields: FieldValues
  orders: boolean
  onField: (key: string, value: string) => void
}): React.JSX.Element {
  const prefix = useId()
  const t = useTranslate()
  const pair = app.broker?.pairedKeys
  const needPair = pair && (orders || Object.values(fields).some((value) => value.trim()))
  return (
    <>
      {app.fields.map((field, index) => {
        const { key, optional, visible } = field
        const id = `${prefix}-${index}`
        const value = fields[key] ?? ''
        if (field.input === 'toggle') {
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
        const account = Boolean(field.account)
        const invalid =
          (Boolean(value) || (orders && account) || needPair) &&
          investmentFieldValue(app, field, fields, orders) === undefined
        const hint =
          pair && !value.trim() && invalid
            ? t('investment.apps.keysRequired', 'Enter both keys for balances and orders.')
            : account && optional && orders && !value.trim()
              ? t(
                  'investment.apps.accountRequired',
                  'Enter a valid account number for balances and orders.'
                )
              : (fieldHint(field, t) ??
                (invalid
                  ? t('investment.apps.invalid', 'Check the format and remove spaces.')
                  : null))
        return (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={id}>
              {fieldName(field, t)}
              {optional && !orders && !needPair ? (
                <span className="text-xs font-normal text-muted-foreground">
                  {t('investment.apps.optional', 'Optional')}
                </span>
              ) : null}
            </Label>
            <Input
              id={id}
              type={!visible ? 'password' : (field.input ?? 'text')}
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
