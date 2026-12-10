import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createDotRenderer, type DotRenderer } from "./dotRenderer";
import init from "./pkg/rust_crate";
import "./App.css";

const MIN_DOTS = 1_000;
const MAX_DOTS = 2_000_000;
const DEFAULT_DOTS = 100_000;
const SLIDER_STEPS = 1_000;

/** The slider is logarithmic so the low end (where dots are sparse) is usable. */
const sliderToDots = (value: number) =>
  Math.round(MIN_DOTS * (MAX_DOTS / MIN_DOTS) ** (value / SLIDER_STEPS));

const dotsToSlider = (dots: number) =>
  Math.round(
    (Math.log(dots / MIN_DOTS) / Math.log(MAX_DOTS / MIN_DOTS)) * SLIDER_STEPS,
  );

function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<DotRenderer | null>(null);

  const [slider, setSlider] = useState(() => dotsToSlider(DEFAULT_DOTS));
  const [seed, setSeed] = useState(0);
  const [inside, setInside] = useState<number | null>(null);
  const [wasmReady, setWasmReady] = useState(false);
  const [rendererReady, setRendererReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const numberOfDots = sliderToDots(slider);

  useEffect(() => {
    let disposed = false;
    let renderer: DotRenderer | null = null;

    const boot = async () => {
      try {
        await init();
        if (disposed) return;
        setWasmReady(true);

        if (!canvasRef.current) return;
        renderer = await createDotRenderer(canvasRef.current);
        if (disposed) {
          renderer.destroy();
          return;
        }

        rendererRef.current = renderer;
        setRendererReady(true);
      } catch (cause) {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    };

    void boot();

    return () => {
      disposed = true;
      renderer?.destroy();
      rendererRef.current = null;
      setRendererReady(false);
    };
  }, []);

  useEffect(() => {
    if (rendererReady) rendererRef.current?.setCount(numberOfDots);
  }, [numberOfDots, rendererReady]);

  useEffect(() => {
    if (rendererReady) rendererRef.current?.setSeed(seed);
  }, [seed, rendererReady]);

  useEffect(() => {
    if (!rendererReady) return;

    const renderer = rendererRef.current;
    if (!renderer) return;

    return renderer.onSample(setInside);
  }, [rendererReady]);

  const changeNumberOfDots = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      setInside(null);
      setSlider(Number(event.target.value));
    },
    [],
  );

  const resample = useCallback(() => {
    setInside(null);
    setSeed((current) => (current + 1) % 0x7fffffff);
  }, []);

  const pending = inside === null;
  const piEstimate =
    inside !== null && numberOfDots > 0 ? (4 * inside) / numberOfDots : 0;
  const piError = Math.abs(piEstimate - Math.PI);

  return (
    <main className="app">
      <header>
        <h1>Monte Carlo π</h1>
        <p className="lede">
          Every dot is created, animated, and counted by the same WGSL shader —
          the count is recomputed after every frame, so the estimate moves with
          the dots as they bounce across the circle.
        </p>
      </header>

      <div className="stage">
        <canvas ref={canvasRef} className="dot-canvas" />
        <svg
          className="overlay"
          viewBox="-1 -1 2 2"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <rect x="-1" y="-1" width="2" height="2" />
          <circle cx="0" cy="0" r="1" />
        </svg>
      </div>

      <dl className="readout">
        <div>
          <dt>π estimate</dt>
          <dd>{pending ? "…" : piEstimate.toFixed(6)}</dd>
        </div>
        <div>
          <dt>error</dt>
          <dd>{pending ? "…" : piError.toFixed(6)}</dd>
        </div>
        <div>
          <dt>inside</dt>
          <dd>{pending ? "…" : inside.toLocaleString("en-US")}</dd>
        </div>
        <div>
          <dt>dots</dt>
          <dd>{numberOfDots.toLocaleString("en-US")}</dd>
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
  );
}

export default App;
