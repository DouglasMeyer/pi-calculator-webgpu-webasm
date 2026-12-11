import type { DotRenderer } from "./dotRenderer";

type WasmModule = typeof import("./pkg/rust_crate");

/** Motion is periodic; wrapping keeps `f32` precision good on long sessions. */
const TIME_WRAP_SECONDS = 600;

let wasmPromise: Promise<WasmModule> | null = null;

/**
 * Loads and instantiates the wasm renderer once. The module is only requested
 * when the WebGL2 fallback is actually used, so WebGPU sessions never download
 * wgpu's wasm payload.
 */
function loadWasm(): Promise<WasmModule> {
  if (!wasmPromise) {
    wasmPromise = import("./pkg/rust_crate")
      .then(async (module) => {
        await module.default();
        return module;
      })
      .catch((cause) => {
        wasmPromise = null;
        throw cause;
      });
  }
  return wasmPromise;
}

/**
 * WebGL2 fallback renderer. The drawing lives in Rust (`rust-crate`), which
 * uses `wgpu`'s WebGL backend. Because WebGL2 has no compute shaders, the dot
 * count is reduced on the CPU in Rust, a chunk per frame; `render` returns a
 * value only when a full sweep has finished.
 */
export async function createWebGlDotRenderer(
  canvas: HTMLCanvasElement,
): Promise<DotRenderer> {
  const { WebGlDots } = await loadWasm();
  const dots = await WebGlDots.create(canvas);

  const listeners = new Set<(inside: number) => void>();
  let destroyed = false;
  let requestId = 0;
  let elapsed = 0;
  let lastFrame = performance.now();

  const frame = (now: number) => {
    if (destroyed) return;

    const delta = Math.min(Math.max((now - lastFrame) / 1000, 0), 0.1);
    lastFrame = now;
    elapsed = (elapsed + delta) % TIME_WRAP_SECONDS;

    const inside = dots.render(elapsed);
    if (inside !== undefined) {
      for (const listener of listeners) listener(inside);
    }

    requestId = requestAnimationFrame(frame);
  };

  requestId = requestAnimationFrame(frame);

  return {
    setCount(count) {
      if (!destroyed) dots.setCount(Math.max(0, Math.floor(count)));
    },
    setSeed(seed) {
      if (!destroyed) dots.setSeed(seed >>> 0);
    },
    onSample(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelAnimationFrame(requestId);
      listeners.clear();
      dots.destroy();
      dots.free();
    },
  };
}
