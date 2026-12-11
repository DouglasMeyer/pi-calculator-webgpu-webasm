import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { createDotRenderer, type DotRenderer } from "./dotRenderer";
import { createWebGlDotRenderer } from "./webglRenderer";
import "./App.css";

type Backend = "webgpu" | "webgl2";

const MIN_DOTS = 1_000;
const MAX_DOTS = 2_000_000;
const DEFAULT_DOTS = 100_000;
const SLIDER_STEPS = 1_000;

const NUMBER_FORMAT = new Intl.NumberFormat("en-US");

/** The slider is logarithmic so the low end (where dots are sparse) is usable. */
const sliderToDots = (value: number) =>
  Math.round(MIN_DOTS * (MAX_DOTS / MIN_DOTS) ** (value / SLIDER_STEPS));

const dotsToSlider = (dots: number) =>
  Math.round(
    (Math.log(dots / MIN_DOTS) / Math.log(MAX_DOTS / MIN_DOTS)) * SLIDER_STEPS,
  );

function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [renderer, setRenderer] = useState<DotRenderer | null>(null);
  const [backend, setBackend] = useState<Backend | null>(null);
  const [slider, setSlider] = useState(() => dotsToSlider(DEFAULT_DOTS));
  const [seed, setSeed] = useState(0);
  const [inside, setInside] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const numberOfDots = sliderToDots(slider);

  useEffect(() => {
    let disposed = false;
    let created: DotRenderer | null = null;

    const boot = async () => {
      try {
        if (disposed || !canvasRef.current) return;
        const canvas = canvasRef.current;

        // `?renderer=webgl2` forces the fallback, which is handy for testing it
        // on machines that do support WebGPU.
        const forced = new URLSearchParams(window.location.search).get(
          "renderer",
        );
        const forceWebGl2 =
          forced === "webgl2" || forced === "webgl" || forced === "gl";

        let createdRenderer: DotRenderer;
        try {
          if (forceWebGl2) {
            throw new Error("WebGL2 forced by the ?renderer query parameter.");
          }
          createdRenderer = await createDotRenderer(canvas);
          if (!disposed) setBackend("webgpu");
        } catch (webgpuCause) {
          if (disposed) return;
          console.warn(
            forceWebGl2
              ? "Skipping WebGPU because ?renderer=webgl2 was requested."
              : "WebGPU unavailable; falling back to WebGL2.",
            webgpuCause,
          );
          createdRenderer = await createWebGlDotRenderer(canvas);
          if (!disposed) setBackend("webgl2");
        }

        created = createdRenderer;
        if (disposed) {
          createdRenderer.destroy();
          return;
        }

        setRenderer(createdRenderer);
      } catch (cause) {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    };

    void boot();

    return () => {
      disposed = true;
      created?.destroy();
      setRenderer(null);
      setBackend(null);
    };
  }, []);

  useEffect(() => {
    if (!renderer) return;
    renderer.setCount(numberOfDots);
    renderer.setSeed(seed);
  }, [renderer, numberOfDots, seed]);

  useEffect(() => {
    return renderer?.onSample(setInside);
  }, [renderer]);

  const changeSlider = (event: ChangeEvent<HTMLInputElement>) => {
    const value = Number(event.target.value);
    setInside(null);
    setSlider(value);
  };

  const resample = () => {
    setInside(null);
    setSeed((current) => (current + 1) % 0x7fffffff);
  };

  const piEstimate = inside === null ? null : (4 * inside) / numberOfDots;
  const piError = piEstimate === null ? null : Math.abs(piEstimate - Math.PI);

  return (
    <main className="app">
      <header>
        <h1>Monte Carlo π</h1>
        <p className="lede">
          {backend === "webgl2"
            ? "WebGL2 fallback: every dot is created and animated by one GLSL shader, and the count is reduced on the CPU across a few frames so the estimate keeps up with the dots."
            : "Every dot is created, animated, and counted by the same WGSL shader — the count is recomputed after every frame, so the estimate moves with the dots as they bounce across the circle."}
        </p>
        {backend && (
          <p className="backend">
            renderer: {backend === "webgpu" ? "WebGPU" : "WebGL2 fallback"}
          </p>
        )}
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
          <dd>{piEstimate === null ? "…" : piEstimate.toFixed(6)}</dd>
        </div>
        <div>
          <dt>error</dt>
          <dd>{piError === null ? "…" : piError.toFixed(6)}</dd>
        </div>
        <div>
          <dt>inside</dt>
          <dd>{inside === null ? "…" : NUMBER_FORMAT.format(inside)}</dd>
        </div>
        <div>
          <dt>dots</dt>
          <dd>{NUMBER_FORMAT.format(numberOfDots)}</dd>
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
            onChange={changeSlider}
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
      {!renderer && !error && <p className="status">Loading…</p>}
    </main>
  );
}

export default App;
