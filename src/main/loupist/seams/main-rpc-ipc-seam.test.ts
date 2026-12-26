import { expect, it } from 'vitest'
import { LazyRpcMethodLoader } from '../../runtime/rpc/lazy-rpc-method-group'
import { DEFAULT_LAZY_RPC_METHOD_GROUPS } from '../../runtime/rpc/methods/lazy-rpc-method-groups'

it('excludes hosted connector and Slack mirror methods from the desktop RPC registry', async () => {
  const loader = new LazyRpcMethodLoader([], DEFAULT_LAZY_RPC_METHOD_GROUPS)
  for (const name of [
    'connector.reply',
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
