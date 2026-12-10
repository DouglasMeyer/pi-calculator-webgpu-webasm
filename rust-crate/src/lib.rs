use wasm_bindgen::prelude::*;

/// Initialize panic hook for better error messages in the browser console.
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

// Dot sampling and counting live in `frontend/src/dot.wgsl`. The compute pass
// there reuses the same `hash32`/`dot_position` functions as the render pass, so
// the reported π estimate and the dots on screen cannot drift apart.
