import { handleUpdateRequest } from './range.js'

const DEFAULT_GITHUB_REPO = 'yasmeendawnelle-spec/Atrium'

export default {
  async fetch(request, env) {
    const kv = env.ATRIUM_RELEASES_KV
    const store = kv
      ? {
          getJson: (key) => kv.get(key, { type: 'json' }),
          putJson: (key, value, ttlSeconds) =>
            kv.put(
              key,
              JSON.stringify(value),
              ttlSeconds ? { expirationTtl: Math.max(60, Math.floor(ttlSeconds)) } : undefined,
            ),
          getStream: (key) => kv.get(key, { type: 'stream' }),
          getArrayBuffer: (key) => kv.get(key, { type: 'arrayBuffer' }),
        }
      : null
    const githubRepo = (env.GITHUB_REPO || DEFAULT_GITHUB_REPO).trim()
    const githubToken = typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.trim() ? env.GITHUB_TOKEN.trim() : undefined
    const fetchImpl = (url, init, meta) => {
      const cfInit = meta?.noStore ? { ...init, cf: { cacheTtl: 0, cacheEverything: false } } : init
      return fetch(url, cfInit)
    }
    return handleUpdateRequest(request, store, { githubRepo, githubToken, fetchImpl })
  },
}
