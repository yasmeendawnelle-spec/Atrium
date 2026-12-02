import { useEffect, useState } from 'react'
import { Infinity as InfinityIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  MAX_AGENT_ROUNDS_PRESETS,
  MAX_CUSTOM_AGENT_ROUNDS,
  MIN_MAX_AGENT_ROUNDS,
  normalizeMaxAgentRounds,
} from '@shared/types.ts'

const COMPACT_PRESETS = [40, 100, 200, 0] as const

export function MaxRoundsControl({
  value,
  onChange,
  variant = 'full',
}: {
  value: number | undefined
  onChange: (next: number) => void | Promise<void>
  variant?: 'full' | 'compact'
}) {
  const { t } = useTranslation()
  const current = normalizeMaxAgentRounds(value)
  const isUnlimited = current === 0
  const [draft, setDraft] = useState(isUnlimited ? '' : String(current))
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setDraft(current === 0 ? '' : String(current))
  }, [current])

  const presets = variant === 'compact' ? COMPACT_PRESETS : MAX_AGENT_ROUNDS_PRESETS

  const saveValue = async (next: number) => {
    if (saving) return
    const normalized = normalizeMaxAgentRounds(next, current)
    if (normalized === current) {
      setDraft(normalized === 0 ? '' : String(normalized))
      return
    }
    setSaving(true)
    try {
      await onChange(normalized)
    } finally {
      setSaving(false)
    }
  }

  const commitDraft = () => {
    const clean = draft.trim()
    if (!clean) {
      setDraft(isUnlimited ? '' : String(current))
      return
    }
    const parsed = normalizeMaxAgentRounds(clean, -1)
    if (parsed < 0) {
      setDraft(isUnlimited ? '' : String(current))
      return
    }
    setDraft(parsed === 0 ? '' : String(parsed))
    void saveValue(parsed)
  }

  const parsedDraft = draft.trim() ? normalizeMaxAgentRounds(draft.trim(), -1) : -1
  const draftDirty = parsedDraft >= 0 && parsedDraft !== current

  return (
    <div className={`rounds-control rounds-${variant}`}>
      <div className="rounds-presets" role="radiogroup" aria-label={t('settings.maxAgentRounds')}>
        {presets.map((preset) => {
          const active = current === preset
          const unlimited = preset === 0
          return (
            <button
              key={preset}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={saving}
              className={`rounds-pill${active ? ' active' : ''}${unlimited ? ' is-unlimited' : ''}`}
              onClick={() => void saveValue(preset)}
            >
              {unlimited ? (
                <>
                  <InfinityIcon size={12} strokeWidth={2.2} />
                  <span>{t('settings.maxAgentRoundsUnlimited')}</span>
                </>
              ) : variant === 'compact' ? (
                <span>{preset}</span>
              ) : (
                <span>{t('settings.maxAgentRoundsOption', { count: preset })}</span>
              )}
            </button>
          )
        })}
      </div>

      <div className="rounds-custom-row">
        <div className="rounds-custom-input-wrap">
          <input
            type="number"
            inputMode="numeric"
            min={MIN_MAX_AGENT_ROUNDS}
            max={MAX_CUSTOM_AGENT_ROUNDS}
            step={1}
            className="rounds-custom-input"
            value={draft}
            disabled={saving}
            placeholder={t('settings.maxAgentRoundsCustomPlaceholder')}
            aria-label={t('settings.maxAgentRoundsCustomPlaceholder')}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitDraft()
              } else if (e.key === 'Escape') {
                setDraft(isUnlimited ? '' : String(current))
              }
            }}
          />
          <span className="rounds-custom-unit">{t('settings.maxAgentRoundsUnit')}</span>
        </div>
        {draftDirty && (
          <button
            type="button"
            className="rounds-apply-btn"
            disabled={saving}
            onMouseDown={(e) => e.preventDefault()}
            onClick={commitDraft}
          >
            {t('settings.maxAgentRoundsApply')}
          </button>
        )}
      </div>

      {variant === 'full' && isUnlimited && (
        <div className="rounds-unlimited-note">{t('settings.maxAgentRoundsUnlimitedHint')}</div>
      )}
    </div>
  )
}
