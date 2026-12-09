use wasm_bindgen::prelude::*;

/// Initialize panic hook for better error messages in the browser console.
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

/// Count how many randomly sampled dots fall inside the unit circle.
///
/// This is used by the frontend to estimate PI as:
/// `pi ≈ 4 * dots_in_circle / total_dots`
///
/// A simple deterministic PRNG is used so the result depends only on `total_dots`.
#[wasm_bindgen]
pub fn count_dots_in_circle(total_dots: u32) -> u32 {
    let mut inside: u32 = 0;
    let mut state: u32 = 0xDEAD_BEEF;

    for _ in 0..total_dots {
        // Generate x in [-1.0, 1.0]
        state = lcg_next(state);
        let x = u32_to_unit_range(state);

        // Generate y in [-1.0, 1.0]
        state = lcg_next(state);
        let y = u32_to_unit_range(state);

        if x * x + y * y <= 1.0 {
            inside += 1;
        }
    }

    inside
}

/// Convenience wrapper that returns the PI estimate directly.
#[wasm_bindgen]
pub fn estimate_pi(total_dots: u32) -> f64 {
    if total_dots == 0 {
        return 0.0;
    }

    let inside = count_dots_in_circle(total_dots) as f64;
    4.0 * inside / (total_dots as f64)
}

// linear congruental generator (LCG) for deterministic pseudo-random number generation
fn lcg_next(state: u32) -> u32 {
    state.wrapping_mul(1664525).wrapping_add(1013904223)
}

fn u32_to_unit_range(value: u32) -> f64 {
    (value as f64 / u32::MAX as f64) * 2.0 - 1.0
}
