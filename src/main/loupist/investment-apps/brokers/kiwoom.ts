import type { Context } from '../types'
import { investmentProblems } from '../../../../shared/loupist/investment-problems'
import { receipt, type Operation } from './broker'
import { authorize } from './tokens'

export async function kiwoom(ctx: Context, operation: Operation): Promise<unknown> {
  const {
    KIWOOM_APP_KEY: appkey,
    KIWOOM_SECRET_KEY: secretkey,
    KIWOOM_ACCOUNT: account
  } = ctx.fields
  if (operation.kind !== 'quote' && !/^\d{10}$/.test(account)) {
    throw new Error(investmentProblems.ACCOUNT)
  }
  const origin =
    ctx.environment === 'paper' ? 'https://mockapi.kiwoom.com' : 'https://api.kiwoom.com'
  const contentType = { 'Content-Type': 'application/json;charset=UTF-8' }
  const request = await authorize(
    ctx,
    `${origin}/oauth2/token`,
    appkey,
    secretkey,
    {
      method: 'POST',
      headers: contentType,
      body: JSON.stringify({ grant_type: 'client_credentials', appkey, secretkey })
    },
    { field: 'token' }
  )
  const send = async (
    path: string,
    id: string,
    body: Record<string, string>
  ): Promise<Record<string, unknown>> => {
    const data = await request(`${origin}/api/dostk/${path}`, {
      method: 'POST',
      headers: { ...contentType, 'api-id': id },
      body: JSON.stringify(body)
    })
    if (
      data.return_code !== 0 &&
      !(typeof data.return_code === 'string' && /^0+$/.test(data.return_code))
    ) {
      throw new Error('Kiwoom rejected the request.')
    }
    return data
  }
  if (operation.kind === 'quote') {
    return send('stkinfo', 'ka10001', { stk_cd: operation.symbol })
  }
  const { acctNo } = await send('acnt', 'ka00001', {})
  if (acctNo !== account) {
    throw new Error('Check the account linked to the Kiwoom key.')
  }
  if (operation.kind === 'balance') {
    return send('acnt', 'kt00018', { qry_tp: '1', dmst_stex_tp: 'KRX' })
  }
  const { symbol, price, quantity, side } = operation.order
  const data = await send('ordr', side === 'buy' ? 'kt10000' : 'kt10001', {
    dmst_stex_tp: 'KRX',
    stk_cd: symbol,
    ord_qty: quantity,
    ord_uv: price,
    trde_tp: '0',
    cond_uv: ''
  })
  return receipt(data.ord_no)
}
