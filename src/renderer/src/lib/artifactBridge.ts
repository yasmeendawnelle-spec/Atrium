// Controlled postMessage bridge between sandboxed <iframe sandbox="allow-scripts">
// Artifacts and the Atrium host renderer (scoped persistent storage + AI completion).
import { call, errorMessage } from './api.ts'
export {
  buildArtifactBridgeBootstrapScript,
  type ArtifactBridgeMeta,
} from '@shared/artifactBridgeBootstrap.ts'

export function attachArtifactHostBridge(
  getTargetWindow: () => Window | null,
  opts: {
    scopeId: string
    conversationId?: string
    onActivity?: (state: { aiBusy: number }) => void
  },
): () => void {
  let aiBusy = 0
  const notify = () => opts.onActivity?.({ aiBusy })

  const onMessage = (event: MessageEvent) => {
    const target = getTargetWindow()
    if (!target || event.source !== target) return
    const data = event.data as
      | {
          __atriumArtifactBridge?: boolean
          requestId?: string
          method?: string
          payload?: Record<string, unknown>
        }
      | undefined
    if (!data || data.__atriumArtifactBridge !== true || typeof data.requestId !== 'string') return

    const requestId = data.requestId
    const method = data.method
    const payload = data.payload ?? {}

    const reply = (ok: boolean, result?: unknown, error?: string) => {
      try {
        target.postMessage(
          {
            __atriumArtifactBridgeReply: true,
            requestId,
            ok,
            result,
            error,
          },
          '*',
        )
      } catch {
        /* frame already detached */
      }
    }

    void (async () => {
      try {
        switch (method) {
          case 'storage.get': {
            const res = await call(
              'artifactApps.storageGet',
              opts.scopeId,
              String(payload.key ?? ''),
              Boolean(payload.shared),
            )
            reply(true, res)
            return
          }
          case 'storage.set': {
            const res = await call(
              'artifactApps.storageSet',
              opts.scopeId,
              String(payload.key ?? ''),
              typeof payload.value === 'string' ? payload.value : JSON.stringify(payload.value ?? ''),
              Boolean(payload.shared),
            )
            reply(true, res)
            return
          }
          case 'storage.delete': {
            const res = await call(
              'artifactApps.storageDelete',
              opts.scopeId,
              String(payload.key ?? ''),
              Boolean(payload.shared),
            )
            reply(true, res)
            return
          }
          case 'storage.list': {
            const res = await call(
              'artifactApps.storageList',
              opts.scopeId,
              typeof payload.prefix === 'string' ? payload.prefix : undefined,
              Boolean(payload.shared),
            )
            reply(true, res)
            return
          }
          case 'storage.clear': {
            const res = await call('artifactApps.storageClear', opts.scopeId)
            reply(true, res)
            return
          }
          case 'ai.complete': {
            aiBusy++
            notify()
            try {
              const res = await call('artifactApps.complete', {
                scopeId: opts.scopeId,
                conversationId: opts.conversationId,
                prompt: String(payload.prompt ?? ''),
                system: typeof payload.system === 'string' ? payload.system : undefined,
                maxTokens: typeof payload.maxTokens === 'number' ? payload.maxTokens : undefined,
              })
              reply(true, res)
            } finally {
              aiBusy = Math.max(0, aiBusy - 1)
              notify()
            }
            return
          }
          default:
            reply(false, undefined, `Unsupported artifact bridge method: ${String(method)}`)
        }
      } catch (err) {
        reply(false, undefined, errorMessage(err))
      }
    })()
  }

  window.addEventListener('message', onMessage)
  return () => window.removeEventListener('message', onMessage)
}
