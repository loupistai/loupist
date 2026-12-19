import type { RuntimeRpcSuccess } from '../../shared/remote-runtime/rpc/runtime-rpc-envelope'

export type ResearchClient = {
  call<TResult>(
    method: 'investment.lens' | 'investment.knowledge',
    params: unknown
  ): Promise<RuntimeRpcSuccess<TResult>>
}
