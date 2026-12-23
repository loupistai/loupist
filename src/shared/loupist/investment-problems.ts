export const investmentProblems = {
  audience: 'Use a direct owner chat with an active private bot without mirrors.',
  expired: 'This connector session expired. Start a new chat in Loupist.',
  profile: 'The saved connection or bot link is missing. Reconnect in Loupist.',
  workspace: 'Enable this connection for this workspace and agent in Loupist.',
  AUTH: 'The provider rejected the credentials. Check the key and its activation status.',
  ACCOUNT: 'Enter a valid account number for balances and orders.',
  ACCESS: 'Access denied. Check API permissions and allowed IP addresses.',
  NETWORK: 'Couldn’t reach the provider securely. Check your network and proxy settings.',
  SERVICE: 'The provider couldn’t complete the request. Try again later.',
  quota: 'The provider’s request limit was reached. Check your quota before trying again.'
}

export type InvestmentProblem = keyof typeof investmentProblems
