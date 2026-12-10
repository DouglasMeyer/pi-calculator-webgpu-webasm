import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import init, { dots_in_circle } from './pkg/rust_crate'
import { createDotRenderer, type DotRenderer } from './dotRenderer'
import './App.css'

const MIN_DOTS = 1_000
const MAX_DOTS = 4_000_000
const DEFAULT_DOTS = 100_000
const SLIDER_STEPS = 1_000

/** The slider is logarithmic so the low end (where dots are sparse) is usable. */
const sliderToDots = (value: number) =>
  Math.round(MIN_DOTS * (MAX_DOTS / MIN_DOTS) ** (value / SLIDER_STEPS))

const dotsToSlider = (dots: number) =>
  Math.round((Math.log(dots / MIN_DOTS) / Math.log(MAX_DOTS / MIN_DOTS)) * SLIDER_STEPS)

type Sample = { dots: number; inside: number }

function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<DotRenderer | null>(null)

  const [slider, setSlider] = useState(() => dotsToSlider(DEFAULT_DOTS))
  const [seed, setSeed] = useState(0)
  const [sample, setSample] = useState<Sample | null>(null)
  const [wasmReady, setWasmReady] = useState(false)
  const [rendererReady, setRendererReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const numberOfDots = sliderToDots(slider)

  useEffect(() => {
    let disposed = false
    let renderer: DotRenderer | null = null

    const boot = async () => {
      try {
        await init()
        if (disposed) return
        setWasmReady(true)

        if (!canvasRef.current) return
        renderer = await createDotRenderer(canvasRef.current)
        if (disposed) {
          renderer.destroy()
          return
        }

        rendererRef.current = renderer
        setRendererReady(true)
      } catch (cause) {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }
    }

    void boot()

    return () => {
      disposed = true
      renderer?.destroy()
      rendererRef.current = null
      setRendererReady(false)
    }
  }, [])

  useEffect(() => {
    if (rendererReady) rendererRef.current?.setCount(numberOfDots)
  }, [numberOfDots, rendererReady])

  useEffect(() => {
    if (rendererReady) rendererRef.current?.setSeed(seed)
  }, [seed, rendererReady])

  // Counting the sample is O(dots) on the main thread, so debounce it while the
  // slider is being dragged. The displayed estimate always belongs to exactly
  // one dot count (see `pending` below), never a mix of old count + new dots.
  useEffect(() => {
    if (!wasmReady) return

    const timeout = setTimeout(() => {
      setSample({ dots: numberOfDots, inside: dots_in_circle(numberOfDots, seed) })
    }, 120)

    return () => clearTimeout(timeout)
  }, [wasmReady, numberOfDots, seed])

  const changeNumberOfDots = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setSlider(Number(event.target.value))
  }, [])

  const resample = useCallback(() => {
    setSeed((current) => (current + 1) % 0x7fffffff)
  }, [])

  const pending = sample === null || sample.dots !== numberOfDots
  const piEstimate = sample && sample.dots > 0 ? (4 * sample.inside) / sample.dots : 0
  const piError = Math.abs(piEstimate - Math.PI)

  return (
    <main className="app">
      <header>
        <h1>Monte Carlo π</h1>
        <p className="lede">
          Every dot is created and animated by the WGSL vertex shader — Rust only counts the same
          samples to estimate π. Nothing but a 16-byte uniform crosses to the GPU each frame.
        </p>
      </header>

      <div className="stage">
        <canvas ref={canvasRef} className="dot-canvas" />
        <svg className="overlay" viewBox="-1 -1 2 2" preserveAspectRatio="none" aria-hidden="true">
          <rect x="-1" y="-1" width="2" height="2" />
          <circle cx="0" cy="0" r="1" />
        </svg>
      </div>

      <dl className="readout">
        <div>
          <dt>π estimate</dt>
          <dd>{pending ? '…' : piEstimate.toFixed(6)}</dd>
        </div>
        <div>
          <dt>error</dt>
          <dd>{pending ? '…' : piError.toExponential(1)}</dd>
        </div>
        <div>
          <dt>inside</dt>
          <dd>{pending ? '…' : sample.inside.toLocaleString('en-US')}</dd>
        </div>
        <div>
          <dt>dots</dt>
          <dd>{numberOfDots.toLocaleString('en-US')}</dd>
        </div>
      </dl>

      <div className="controls">
        <label>
          <span>Dots</span>
          <input
            type="range"
            min={0}
            max={SLIDER_STEPS}
            value={slider}
            onChange={changeNumberOfDots}
          />
        </label>
        <button type="button" onClick={resample}>
          Resample
        </button>
      </div>

      <p className="legend">
        <span>
          <i className="swatch swatch--inside" />
          sampled inside the circle
        </span>
        <span>
          <i className="swatch swatch--outside" />
          sampled outside
        </span>
      </p>

      {error && <p className="error">{error}</p>}
      {!wasmReady && !error && <p className="status">Loading WASM…</p>}
    </main>
  )
}

export default App
