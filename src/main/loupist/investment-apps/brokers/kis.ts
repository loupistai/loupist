import type { Context } from '../types'
import { investmentProblems } from '../../../../shared/loupist/investment-problems'
import { receipt, response, type Operation } from './broker'
import { authorize } from './tokens'

export async function kis(ctx: Context, operation: Operation): Promise<unknown> {
  const { KIS_ACCOUNT: account, KIS_APP_KEY: appkey, KIS_APP_SECRET: appsecret } = ctx.fields
  if (operation.kind !== 'quote' && !/^\d{10}$/.test(account)) {
    throw new Error(investmentProblems.ACCOUNT)
  }
  const paper = ctx.environment === 'paper'
  const origin = paper
    ? 'https://openapivts.koreainvestment.com:29443'
    : 'https://openapi.koreainvestment.com:9443'
  const contentType = { 'Content-Type': 'application/json; charset=utf-8' }
  const request = await authorize(
    ctx,
    `${origin}/oauth2/tokenP`,
    appkey,
    appsecret,
    {
      method: 'POST',
      headers: contentType,
      body: JSON.stringify({ grant_type: 'client_credentials', appkey, appsecret })
    },
    { field: 'access_token', cooldownMs: 60_000 }
  )
  const accountParams = () => ({ CANO: account.slice(0, 8), ACNT_PRDT_CD: account.slice(8) })
  const send = async (
    path: string,
    trId: string,
    params: Record<string, string>
  ): Promise<Record<string, unknown>> => {
    const post = operation.kind === 'order'
    const url = `${origin}/uapi/domestic-stock/v1/${path}${post ? '' : `?${new URLSearchParams(params)}`}`
    const data = await request(url, {
      method: post ? 'POST' : 'GET',
      headers: {
        ...contentType,
        appkey,
        appsecret,
        custtype: 'P',
        tr_id: trId
      },
      ...(post && { body: JSON.stringify(params) })
    })
    const code = data.msg_cd ?? data.error_code
    if (code === 'EGW00133') {
      throw new Error('EGW00133')
    }
    if (data.rt_cd !== '0') {
      throw new Error('KIS rejected the request.')
    }
    return data
  }
  const prefix = paper ? 'V' : 'T'
  switch (operation.kind) {
    case 'quote': {
      const data = await send('quotations/inquire-price', 'FHKST01010100', {
        FID_COND_MRKT_DIV_CODE: 'J',
        FID_INPUT_ISCD: operation.symbol
      })
      return response(data.output)
    }
    case 'balance':
      return send('trading/inquire-balance', `${prefix}TTC8434R`, {
        ...accountParams(),
        AFHR_FLPR_YN: 'N',
        OFL_YN: '',
        INQR_DVSN: '02',
        UNPR_DVSN: '01',
        FUND_STTL_ICLD_YN: 'N',
        FNCG_AMT_AUTO_RDPT_YN: 'N',
        PRCS_DVSN: '00',
        CTX_AREA_FK100: '',
        CTX_AREA_NK100: ''
      })
    case 'order': {
      const { symbol, quantity, price, side } = operation.order
      const data = await send(
        'trading/order-cash',
        prefix + (side === 'buy' ? 'TTC0012U' : 'TTC0011U'),
        {
          ...accountParams(),
          PDNO: symbol,
          ORD_DVSN: '00',
          ORD_QTY: quantity,
          ORD_UNPR: price,
          EXCG_ID_DVSN_CD: 'KRX',
          SLL_TYPE: side === 'sell' ? '01' : '',
          CNDT_PRIC: ''
        }
      )
      return receipt(response(data.output).ODNO)
    }
  }
}
