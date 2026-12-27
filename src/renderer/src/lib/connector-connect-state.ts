import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { BOT_SLACK_DESKTOP_ERRORS } from '../../../shared/connector-bot-slack-contract'
import * as flow from './connector-connect-flow'

export {
  hasConnectorResume,
  useConnectorConnect,
  type ConnectorConnectView
} from './connector-connect-store'

// Both local and paired sign-ins must stay inert, even with a pending return saved before an upgrade.
const disabled = (): Promise<void> => Promise.resolve()
export const startConnectorConnect: typeof flow.startConnectorConnect =
  product.hostedServicesEnabled ? flow.startConnectorConnect : disabled
export const connectAnotherAccount: typeof flow.connectAnotherAccount =
  product.hostedServicesEnabled ? flow.connectAnotherAccount : disabled
export const cancelConnectorConnect: typeof flow.cancelConnectorConnect =
  product.hostedServicesEnabled ? flow.cancelConnectorConnect : () => undefined
export const redeemConnectorLink: typeof flow.redeemConnectorLink = product.hostedServicesEnabled
  ? flow.redeemConnectorLink
  : () => Promise.resolve({ ok: false, error: BOT_SLACK_DESKTOP_ERRORS.failed })
