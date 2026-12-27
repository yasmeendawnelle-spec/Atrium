import { useEffect, useMemo, useState } from 'react'
import { AlertCircle, Check, ChevronRight, Plus, RefreshCw, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  classifyModelVendor,
  formatModelForProvider,
  groupModelsByVendor,
  isAtriumCloudProvider,
  matchesModelQuery,
  summarizeVendorChannels,
} from '@shared/relaypulse.ts'
import type { ProviderDraft } from '@shared/types.ts'
import { call, errorMessage } from '../lib/api.ts'
import { useFeatureText } from '../locales/features.ts'
import { Dialog } from './Dialog.tsx'
import { Tile } from './Tile.tsx'

export function ModelCatalogDialog({
  title,
  target,
  initialSelected,
  initialDefault,
  suggestedIds = [],
  isAtriumCloud,
  onConfirm,
  onClose,
}: {
  title: string
  target: ProviderDraft | string
  initialSelected: readonly string[]
  initialDefault: string
  suggestedIds?: readonly string[]
  isAtriumCloud?: boolean
  onConfirm: (selectedModels: string[], defaultModel: string) => Promise<void> | void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const ft = useFeatureText()
  const isCloud = isAtriumCloud ?? (typeof target !== 'string' && isAtriumCloudProvider(target))
  const [fetching, setFetching] = useState(true)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const [fetched, setFetched] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [customInput, setCustomInput] = useState('')
  const [selected, setSelected] = useState<string[]>(() => {
    const clean = [...new Set(initialSelected.map((m) => m.trim()).filter(Boolean))]
    return clean.length > 0 ? clean : initialDefault.trim() ? [initialDefault.trim()] : []
  })
  const [defaultModel, setDefaultModel] = useState<string>(initialDefault.trim())
  const [saving, setSaving] = useState(false)
  const [expandedVendors, setExpandedVendors] = useState<Record<string, boolean>>({})

  const runFetch = async () => {
    setFetching(true)
    setFetchError(null)
    try {
      const res = await call('providers.fetchModels', target)
      if (!res.ok) {
        setFetchError(res.error || t('modelCatalog.fetchFailed'))
      } else {
        setFetched(res.models ?? [])
        if ((res.models?.length ?? 0) === 0) {
          setFetchError(t('modelCatalog.emptyList'))
        }
      }
    } catch (err) {
      setFetchError(errorMessage(err))
    } finally {
      setFetching(false)
    }
  }

  useEffect(() => {
    void runFetch()
  }, [])

  const fetchedSet = useMemo(() => new Set(fetched), [fetched])
  const suggestedSet = useMemo(() => new Set(suggestedIds), [suggestedIds])

  const catalog = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    const push = (id: string) => {
      const clean = id.trim()
      if (!clean || seen.has(clean)) return
      seen.add(clean)
      out.push(clean)
    }
    for (const id of fetched) push(id)
    for (const id of selected) push(id)
    for (const id of suggestedIds) push(id)
    return out
  }, [fetched, selected, suggestedIds])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter((id) =>
      matchesModelQuery(id, q, { isCloud, extra: [classifyModelVendor(id).label] }),
    )
  }, [catalog, query, isCloud])

  const selectedSet = useMemo(() => new Set(selected), [selected])

  const toggle = (id: string) => {
    setSelected((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((m) => m !== id)
        if (defaultModel === id) setDefaultModel(next[0] ?? '')
        return next
      }
      if (!defaultModel) setDefaultModel(id)
      return [...prev, id]
    })
  }

  const makeDefault = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev : [...prev, id]))
    setDefaultModel(id)
  }

  const selectAllFiltered = () => {
    setSelected((prev) => {
      const next = [...prev]
      const set = new Set(next)
      for (const id of filtered) {
        if (!set.has(id)) {
          set.add(id)
          next.push(id)
        }
      }
      if (!defaultModel && next[0]) setDefaultModel(next[0])
      return next
    })
  }

  const clearFiltered = () => {
    const filterSet = new Set(filtered)
    setSelected((prev) => {
      const next = prev.filter((id) => !filterSet.has(id) || id === defaultModel)
      return next
    })
  }

  const addCustom = () => {
    const clean = customInput.trim()
    if (!clean) return
    setSelected((prev) => (prev.includes(clean) ? prev : [...prev, clean]))
    if (!defaultModel) setDefaultModel(clean)
    setCustomInput('')
  }

  const handleConfirm = async () => {
    if (selected.length === 0) return
    setSaving(true)
    try {
      const finalDefault = selected.includes(defaultModel) ? defaultModel : selected[0]!
      await onConfirm(selected, finalDefault)
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog title={title} onClose={onClose} wide>
      <div className="rp-catalog">
        <div className="rp-catalog-top">
          <div className="rp-catalog-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('modelCatalog.searchPlaceholder', { fetched: fetched.length, total: catalog.length })}
            />
          </div>
          <button type="button" className="btn btn-small" disabled={fetching} onClick={() => void runFetch()}>
            <RefreshCw size={13} className={fetching ? 'spin' : ''} />
            <span>{fetching ? t('modelCatalog.fetching') : t('modelCatalog.refetch')}</span>
          </button>
        </div>

        <div className="rp-catalog-bar">
          <span className="rp-catalog-count">{t('modelCatalog.selectedCount', { count: selected.length })}</span>
          <div className="rp-catalog-bar-actions">
            <button type="button" className="btn btn-small" disabled={filtered.length === 0} onClick={selectAllFiltered}>
              {t('modelCatalog.selectAllFiltered')}
            </button>
            <button type="button" className="btn btn-small" disabled={filtered.length === 0} onClick={clearFiltered}>
              {t('modelCatalog.keepDefaultOnly')}
            </button>
          </div>
        </div>

        {fetchError && (
          <div className="rp-alert-error" role="alert">
            <AlertCircle size={14} />
            <span>{fetchError}</span>
          </div>
        )}

        <div className="rp-catalog-list" role="group" aria-label={t('modelCatalog.listAria')}>
          {fetching && catalog.length === 0 ? (
            <div className="rp-catalog-empty">{t('modelCatalog.loadingList')}</div>
          ) : filtered.length === 0 ? (
            <div className="rp-catalog-empty">{t('modelCatalog.noMatches')}</div>
          ) : (
            (() => {
              const vendorGroups = groupModelsByVendor(filtered)
              const hasQuery = Boolean(query.trim())
              const renderCatalogRow = (id: string, idx: number) => {
                const checked = selectedSet.has(id)
                const isDef = checked && defaultModel === id
                const parsed = formatModelForProvider(id, isCloud)
                return (
                  <div
                    key={id}
                    style={{ '--cat-i': Math.min(idx, 12) } as React.CSSProperties}
                    className={`rp-catalog-item${checked ? ' selected' : ''}`}
                  >
                    <label className="rp-catalog-check" title={id}>
                      <input
                        type="checkbox"
                        className="rp-sr-checkbox"
                        checked={checked}
                        onChange={() => toggle(id)}
                      />
                      <span className={`rp-catalog-box${checked ? ' checked' : ''}`} aria-hidden="true">
                        {checked && <Check size={11} strokeWidth={2.8} />}
                      </span>
                      <span className={`rp-catalog-id${parsed.isCloudFormatted ? ' is-formatted' : ''}`}>
                        {parsed.displayName}
                      </span>
                    </label>
                    <div className="rp-catalog-right">
                      {fetchedSet.has(id) && <span className="model-suggestion-badge">{t('modelCatalog.badgeApi')}</span>}
                      {!fetchedSet.has(id) && suggestedSet.has(id) && (
                        <span className="model-suggestion-badge">{t('modelCatalog.badgeRecommended')}</span>
                      )}
                      {isDef ? (
                        <span className="chip chip-done">
                          <Check size={11} />
                          {t('modelCatalog.badgeDefault')}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost btn-small rp-catalog-default-btn"
                          onClick={() => makeDefault(id)}
                        >
                          {t('modelCatalog.setDefault')}
                        </button>
                      )}
                    </div>
                  </div>
                )
              }

              return vendorGroups.map((vg) => {
                const isOpen = hasQuery || Boolean(expandedVendors[vg.id])
                const checkedCount = vg.models.filter((id) => selectedSet.has(id)).length
                const channelSummary = summarizeVendorChannels(vg.models, isCloud)
                let rowIdx = 0
                return (
                  <div key={vg.id} className="rp-catalog-vendor-group">
                    <button
                      type="button"
                      className={`rp-catalog-vendor-head${isOpen ? ' open' : ''}`}
                      aria-expanded={isOpen}
                      onClick={() =>
                        setExpandedVendors((prev) => ({
                          ...prev,
                          [vg.id]: !prev[vg.id],
                        }))
                      }
                    >
                      <span className="model-group-label">
                        <ChevronRight size={13} className={`chev${isOpen ? ' open' : ''}`} />
                        <Tile name={vg.tileName} />
                        <span>{vg.label}</span>
                        {channelSummary.tags.length > 0 && (
                          <span className="model-vendor-tags">
                            {channelSummary.tags.slice(0, 3).map((tag) => (
                              <span key={tag} className="model-channel-tag">
                                {tag}
                              </span>
                            ))}
                            {channelSummary.tags.length > 3 && (
                              <span className="model-channel-tag is-more">
                                +{channelSummary.tags.length - 3}
                              </span>
                            )}
                          </span>
                        )}
                      </span>
                      <span className="model-group-right">
                        {checkedCount > 0 && (
                          <span className="model-group-active">{t('modelCatalog.groupSelected', { count: checkedCount })}</span>
                        )}
                        <span className="model-group-count">{vg.models.length}</span>
                      </span>
                    </button>
                    {isOpen &&
                      (channelSummary.hasMultipleChannels
                        ? channelSummary.subgroups.map((sg) => (
                            <div key={sg.key} className="rp-catalog-channel-group">
                              <div className="model-channel-subhead catalog">
                                <span className={`model-channel-tag${sg.tag ? '' : ' is-default'}`}>
                                  {sg.tag ?? ft('modelChannel.standard')}
                                </span>
                                <span className="model-channel-subcount">{sg.models.length}</span>
                              </div>
                              {sg.models.map((id) => renderCatalogRow(id, rowIdx++))}
                            </div>
                          ))
                        : vg.models.map((id) => renderCatalogRow(id, rowIdx++)))}
                  </div>
                )
              })
            })()
          )}
        </div>

        <div className="provider-add-model-row">
          <input
            className="input"
            value={customInput}
            placeholder={t('modelCatalog.customPlaceholder')}
            onChange={(e) => setCustomInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                addCustom()
              }
            }}
          />
          <button type="button" className="btn btn-small" disabled={!customInput.trim()} onClick={addCustom}>
            <Plus size={13} />
            <span>{t('common.add')}</span>
          </button>
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || selected.length === 0}
            onClick={() => void handleConfirm()}
          >
            {saving ? t('common.saving') : t('modelCatalog.confirmSelection', { count: selected.length })}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
