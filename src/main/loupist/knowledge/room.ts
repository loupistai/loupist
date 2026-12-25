import type { KnowledgeRequest } from '../../../shared/rpc-contract/loupist-params'
import type { StorageClient } from '../storage/client'
import { desktopReader, type Access } from '../workspace-access'
import { lookupPublic } from '../asset-cache/identity-hints'
import { requireThat } from '../contract'
import { importWorld } from '../world/publisher'
import { isKnowledgeLookup } from '../context/knowledge-access-policy'
import type { importQueue } from './ingest'
import { builtin } from './builtin'
export function knowledgeRoom(
  access: Access,
  readerEpoch: string,
  storage: StorageClient,
  imports: ReturnType<typeof importQueue>,
  publish: () => void,
  notifyProject: () => void
) {
  const { scope, workspace } = access
  return async function knowledge(
    req: KnowledgeRequest,
    live: () => boolean,
    lifetime: AbortSignal,
    desktop: boolean,
    session: Access['session'],
    cross: boolean,
    direct: boolean
  ) {
    const epoch = desktop || (direct && session && !cross) ? readerEpoch : undefined
    const caller = { ...access, current: live, session, readerEpoch: epoch }
    const guarded = desktopReader(caller, lifetime)
    const chat = !!session
    if (
      req.action === 'world' &&
      ['signal.add', 'signal.list', 'curation.settings', 'curation.configure'].includes(req.verb)
    ) {
      requireThat(desktop || (direct && !cross && req.verb.startsWith('signal.')), 'denied')
      const { control } = await import('../curation/policy')
      const result = await control(
        req.verb,
        req.input,
        workspace,
        session,
        scope,
        storage,
        live,
        lifetime,
        guarded
      )
      requireThat(live(), 'denied')
      if (req.verb === 'signal.add' || req.verb === 'curation.configure') {
        publish()
      }
      return result
    }
    if (req.action === 'ingest') {
      requireThat(!desktop, 'denied')
      return imports.run(
        req,
        chat,
        async (structured) => {
          const result = await guarded('world', (context) => importWorld(context, structured))
          if (
            req.enrich &&
            direct &&
            !cross &&
            !chat &&
            live() &&
            'batch' in result &&
            result.revisionIds?.length &&
            !result.replayed
          ) {
            const claims = result.batch.figures.flatMap((f) =>
              f.subject.claim ? [f.subject.claim] : []
            )
            void lookupPublic(workspace, claims)
          }
          return result
        },
        live,
        !cross || direct,
        lifetime
      )
    }
    if (
      [
        'identity.merge',
        'identity.split',
        'identity.undo',
        'identity.list-duplicates',
        'claim.supersede',
        'restore'
      ].includes(req.verb)
    ) {
      requireThat(desktop || (direct && !cross), 'denied')
    }
    const result = await builtin(storage, scope, live, lifetime, publish, session).run(
      guarded,
      req,
      undefined,
      desktop,
      chat,
      (cross && isKnowledgeLookup(req)) || undefined
    )
    if (desktop && req.verb === 'configure') {
      notifyProject()
    }
    return result
  }
}
