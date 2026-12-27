import { expect, it } from 'vitest'
import { checkCompanionRequest } from '../../../shared/app-lifecycle/identity/loupist-mobile-companion'
import { checkLoupistRuntimeRequest } from '../../../shared/app-lifecycle/identity/loupist-runtime-request'
import { LazyRpcMethodLoader } from '../../runtime/rpc/lazy-rpc-method-group'
import { DEFAULT_LAZY_RPC_METHOD_GROUPS } from '../../runtime/rpc/methods/lazy-rpc-method-groups'

it('excludes hosted connector and Slack mirror methods from the desktop RPC registry', async () => {
  const loader = new LazyRpcMethodLoader([], DEFAULT_LAZY_RPC_METHOD_GROUPS)
  for (const name of [
    'connector.reply',
    'connector.postOwner',
    'connector.wakeReplyPlace',
    'connector.act',
    'connector.react',
    'connector.leaveThread',
    'connector.slackMirror.set',
    'connector.slackMirror.post',
    'connector.slackMirror.status'
  ]) {
    expect(await loader.loadMethod(name)).toBeNull()
  }
  expect([...loader.registry.keys()].filter((name) => name.startsWith('connector.'))).toEqual([])
})

it('refuses phone and hosted operations before dispatch to a different product', () => {
  for (const method of [
    'pairing.renewPhonePass',
    'pairing.provisionRelay',
    'mobileRelay.hosts.list',
    'mobileWeb.bundle.manifest',
    'artifacts.mobileAvailability',
    'artifacts.mobileList'
  ]) {
    expect(() => checkCompanionRequest(method)).toThrow()
    expect(() => checkLoupistRuntimeRequest(method)).toThrow()
  }
  for (const method of [
    'artifacts.list',
    'artifacts.publish',
    'connector.postOwner',
    'bots.slack.state',
    'bots.github.users',
    'bots.linear.members',
    'bots.links.list',
    'bots.access.redeem',
    'bots.discord.install',
    'bots.telegram.startPairing',
    'bots.lark.connectManual',
    'bots.imessage.setup',
    'bots.share.publish',
    'bots.teamShares.add',
    'orcaAccount.subscribe'
  ]) {
    expect(() => checkLoupistRuntimeRequest(method)).toThrow()
  }
  expect(() =>
    checkLoupistRuntimeRequest('bots.create', { fromShare: { reviewId: 'link' } })
  ).toThrow()
  expect(() => checkLoupistRuntimeRequest('pairing.createOffer', { scope: 'mobile' })).toThrow()
})

it('keeps desktop pairing, local bots and terminal files available', async () => {
  const loader = new LazyRpcMethodLoader([], DEFAULT_LAZY_RPC_METHOD_GROUPS)
  for (const method of [
    'bots.list',
    'bots.groups.list',
    'files.readTerminalArtifact',
    'pairing.getDirectEndpoints'
  ]) {
    checkLoupistRuntimeRequest(method)
    expect(await loader.loadMethod(method), method).not.toBeNull()
  }
  checkLoupistRuntimeRequest('pairing.createOffer', { scope: 'runtime' })
  checkLoupistRuntimeRequest('pairing.delegatedMobileDevice.sync', {
    phones: [{ scope: 'runtime' }]
  })
  checkLoupistRuntimeRequest('bots.create', { fromTemplate: { id: 'local' } })
  checkLoupistRuntimeRequest('bots.tools.add')
  checkLoupistRuntimeRequest('investment.lens')
})
