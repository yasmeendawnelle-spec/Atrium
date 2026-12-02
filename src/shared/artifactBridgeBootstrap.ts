// Pure environment-agnostic bootstrap script generator injected into sandboxed
// <iframe sandbox="allow-scripts"> Artifacts for persistent KV storage & AI completion.

export interface ArtifactBridgeMeta {
  scopeId: string
  appId?: string
  title: string
  pinned: boolean
}

export function buildArtifactBridgeBootstrapScript(meta: ArtifactBridgeMeta): string {
  const safeMetaJson = JSON.stringify({
    scopeId: meta.scopeId,
    appId: meta.appId ?? null,
    title: meta.title,
    pinned: Boolean(meta.pinned),
  }).replace(/<\/(script)/gi, '<\\/$1')

  return `(function(){
  if (window.__ATRIUM_BRIDGE_READY__) return;
  window.__ATRIUM_BRIDGE_READY__ = true;
  var info = Object.freeze(${safeMetaJson});
  var seq = 0;
  var pending = new Map();

  window.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (!d || d.__atriumArtifactBridgeReply !== true) return;
    var entry = pending.get(d.requestId);
    if (!entry) return;
    pending.delete(d.requestId);
    clearTimeout(entry.timer);
    if (d.ok) entry.resolve(d.result);
    else entry.reject(new Error(d.error || 'Artifact host bridge error'));
  });

  function invokeHost(method, payload, timeoutMs) {
    return new Promise(function(resolve, reject) {
      if (!window.parent || window.parent === window) {
        reject(new Error('Atrium host bridge is unavailable outside sandbox host.'));
        return;
      }
      var requestId = 'req_' + (++seq) + '_' + Math.random().toString(36).slice(2, 8);
      var timer = setTimeout(function() {
        pending.delete(requestId);
        reject(new Error('Atrium host bridge request timed out: ' + method));
      }, timeoutMs || 50000);
      pending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
      window.parent.postMessage({
        __atriumArtifactBridge: true,
        requestId: requestId,
        method: method,
        payload: payload || {}
      }, '*');
    });
  }

  var storageApi = {
    get: function(key, shared) {
      return invokeHost('storage.get', { key: String(key), shared: Boolean(shared) }, 12000);
    },
    set: function(key, value, shared) {
      var str = typeof value === 'string' ? value : JSON.stringify(value);
      return invokeHost('storage.set', { key: String(key), value: str, shared: Boolean(shared) }, 12000);
    },
    delete: function(key, shared) {
      return invokeHost('storage.delete', { key: String(key), shared: Boolean(shared) }, 12000);
    },
    list: function(prefix, shared) {
      return invokeHost('storage.list', {
        prefix: typeof prefix === 'string' ? prefix : '',
        shared: Boolean(shared)
      }, 12000);
    },
    clear: function() {
      return invokeHost('storage.clear', {}, 12000);
    },
    getJSON: function(key, fallback, shared) {
      return storageApi.get(key, shared).then(function(res) {
        if (!res || typeof res.value !== 'string') return fallback !== undefined ? fallback : null;
        try { return JSON.parse(res.value); } catch (_) { return fallback !== undefined ? fallback : null; }
      });
    },
    setJSON: function(key, data, shared) {
      return storageApi.set(key, JSON.stringify(data), shared);
    }
  };

  function completeWithMeta(promptOrOpts) {
    var payload = typeof promptOrOpts === 'string'
      ? { prompt: promptOrOpts }
      : {
          prompt: String((promptOrOpts && promptOrOpts.prompt) || ''),
          system: promptOrOpts && typeof promptOrOpts.system === 'string' ? promptOrOpts.system : undefined,
          maxTokens: promptOrOpts && typeof promptOrOpts.maxTokens === 'number' ? promptOrOpts.maxTokens : undefined
        };
    return invokeHost('ai.complete', payload, 55000);
  }

  function completeText(promptOrOpts) {
    return completeWithMeta(promptOrOpts).then(function(res) {
      return res && typeof res.text === 'string' ? res.text : '';
    });
  }

  window.storage = {
    get: storageApi.get,
    set: storageApi.set,
    delete: storageApi.delete,
    list: storageApi.list
  };
  window.claude = {
    complete: function(prompt) { return completeText(prompt); }
  };
  window.atriumApp = Object.freeze({
    info: info,
    storage: Object.freeze(storageApi),
    complete: completeText,
    completeWithMeta: completeWithMeta
  });
})();`
}
