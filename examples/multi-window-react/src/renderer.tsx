import { createStore } from '@sovea/mirel/react'
import { type CSSProperties, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { StudioPreset, StudioStore } from './main'

const useStudio = createStore<StudioStore>('studio', {
  initialState: {
    title: 'Untitled Study',
    preset: 'daylight',
    exposure: 0.15,
    showGrid: false,
    exportCount: 0,
  },
})

const PRESETS: readonly { readonly id: StudioPreset; readonly label: string }[] = [
  { id: 'daylight', label: 'Daylight' },
  { id: 'mist', label: 'Mist' },
  { id: 'dusk', label: 'Dusk' },
]

const role = location.hash === '#inspector' ? 'inspector' : 'canvas'
document.title = role === 'canvas' ? 'Canvas' : 'Inspector'

function formatExposure(value: number): string {
  const rounded = Math.abs(value) < 0.005 ? 0 : value
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}`
}

function useRevisionPulse(revision: number): boolean {
  const [pulsing, setPulsing] = useState(false)
  const previous = useRef(revision)
  useEffect(() => {
    if (revision === previous.current) return
    previous.current = revision
    setPulsing(true)
    const timer = setTimeout(() => setPulsing(false), 380)
    return () => clearTimeout(timer)
  }, [revision])
  return pulsing
}

function CanvasWindow() {
  const state = useStudio()
  const { phase, revision, error } = useStudio.useStatus()
  const ready = phase === 'ready'
  const pulsing = useRevisionPulse(revision)
  const [draft, setDraft] = useState('')
  const [failure, setFailure] = useState('')

  function applyTitle() {
    const next = draft.trim()
    if (!ready || !next) return
    setFailure('')
    setDraft('')
    useStudio.actions.setTitle(next).catch((err) => {
      setDraft((current) => current || next)
      setFailure(String(err))
    })
  }

  const stageStyle = {
    '--exposure': String(state.exposure),
    '--light-shift': `${Math.round(state.exposure * 26)}px`,
  } as CSSProperties

  return (
    <main className="window window-canvas" data-role="canvas">
      <header className="titlebar">
        <span className="window-name">Canvas</span>
        <span className={`rev-pill${pulsing ? ' is-pulsing' : ''}`}>{ready ? `Rev ${revision}` : phase}</span>
      </header>

      <section className="canvas-body">
        <div
          className={`preview-stage preset-${state.preset}${state.showGrid ? ' has-grid' : ''}`}
          style={stageStyle}
        >
          <div className="preview-orb orb-primary" />
          <div className="preview-orb orb-secondary" />
          <div className="preview-grid" aria-hidden="true" />
          <div className="preview-glass-card">
            <span className="preview-preset-tag">
              {PRESETS.find((item) => item.id === state.preset)?.label ?? state.preset}
            </span>
            <h1 className="preview-title">{state.title}</h1>
            <div className="preview-meta">
              <span>Exposure {formatExposure(state.exposure)}</span>
              {state.exportCount > 0 && <span className="export-badge">Exported {state.exportCount}</span>}
            </div>
          </div>
        </div>

        {(error || failure) && (
          <p className="error-note" role="alert">
            {error?.message || failure}
          </p>
        )}

        <form
          className="draft-bar"
          onSubmit={(event) => {
            event.preventDefault()
            applyTitle()
          }}
        >
          <input
            aria-label="Draft title"
            value={draft}
            maxLength={48}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Rename study (draft stays local)"
          />
          <button type="submit" className="btn-apply" disabled={!ready || !draft.trim()}>
            Apply
          </button>
        </form>
      </section>
    </main>
  )
}

function InspectorWindow() {
  const state = useStudio()
  const { phase, revision, error } = useStudio.useStatus()
  const ready = phase === 'ready'
  const pulsing = useRevisionPulse(revision)
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState<AbortController | null>(null)

  const presetIndex = Math.max(
    0,
    PRESETS.findIndex((item) => item.id === state.preset),
  )
  const sliderPercent = ((state.exposure + 1) / 2) * 100

  async function runExport() {
    const controller = new AbortController()
    setFailure('')
    setPending(controller)
    try {
      await useStudio.invoke('exportSnapshot', [], { signal: controller.signal })
    } catch (err) {
      if (!controller.signal.aborted) setFailure(String(err))
    } finally {
      setPending(null)
    }
  }

  return (
    <main className="window window-inspector" data-role="inspector">
      <header className="titlebar">
        <span className="window-name">Inspector</span>
        <span className={`rev-pill${pulsing ? ' is-pulsing' : ''}`}>{ready ? `Rev ${revision}` : phase}</span>
      </header>

      <section className="inspector-body">
        <div className="control-group">
          <div className="control-label-row">
            <span className="control-label">Lighting</span>
          </div>
          <fieldset
            className="segmented"
            aria-label="Lighting preset"
            style={{ '--active-index': String(presetIndex) } as CSSProperties}
          >
            <div className="segmented-thumb" aria-hidden="true" />
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                aria-pressed={state.preset === preset.id}
                className={`segmented-option${state.preset === preset.id ? ' is-active' : ''}`}
                disabled={!ready}
                onClick={() => {
                  setFailure('')
                  useStudio.actions.setPreset(preset.id).catch((err) => setFailure(String(err)))
                }}
              >
                {preset.label}
              </button>
            ))}
          </fieldset>
        </div>

        <div className="control-group">
          <div className="control-label-row">
            <label className="control-label" htmlFor="exposure-slider">
              Exposure
            </label>
            <span className="control-value">{formatExposure(state.exposure)}</span>
          </div>
          <input
            id="exposure-slider"
            className="apple-slider"
            type="range"
            min={-1}
            max={1}
            step={0.05}
            value={state.exposure}
            disabled={!ready}
            style={{ '--fill': `${sliderPercent}%` } as CSSProperties}
            onChange={(event) => {
              const next = Number(event.target.value)
              setFailure('')
              useStudio.actions.setExposure(next).catch((err) => setFailure(String(err)))
            }}
          />
        </div>

        <div className="control-row-toggle">
          <span className="control-label">Alignment grid</span>
          <button
            type="button"
            role="switch"
            aria-label="Alignment grid"
            aria-checked={state.showGrid}
            className={`apple-switch${state.showGrid ? ' is-on' : ''}`}
            disabled={!ready}
            onClick={() => {
              setFailure('')
              useStudio.actions.toggleGrid().catch((err) => setFailure(String(err)))
            }}
          >
            <span className="apple-switch-knob" />
          </button>
        </div>

        {(error || failure) && (
          <p className="error-note" role="alert">
            {error?.message || failure}
          </p>
        )}

        <div className="inspector-footer">
          {pending ? (
            <button type="button" className="btn-export is-busy" onClick={() => pending.abort()}>
              <span className="btn-export-progress" aria-hidden="true" />
              <span className="btn-export-label">Cancel export</span>
            </button>
          ) : (
            <button type="button" className="btn-export" disabled={!ready} onClick={runExport}>
              <span className="btn-export-label">Export snapshot</span>
            </button>
          )}
        </div>
      </section>
    </main>
  )
}

const root = document.getElementById('root')
if (root) createRoot(root).render(role === 'canvas' ? <CanvasWindow /> : <InspectorWindow />)
