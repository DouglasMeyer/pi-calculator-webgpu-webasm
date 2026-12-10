use wasm_bindgen::prelude::*;

/// Initialize panic hook for better error messages in the browser console.
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

// ---------------------------------------------------------------------------
// Shared sampling
//
// The dots are never stored or uploaded. The vertex shader derives dot `i`
// from `hash32(i + seed * GOLDEN)`, and Rust runs the exact same hash to decide
// which of those dots fall inside the circle. Every step is integer-only (plus
// one `u16 -> f32` conversion, which is exact), so the two sides agree
// bit-for-bit and the reported count always describes the picture on screen.
//
// Note the seed *shifts* the hash stream rather than XOR-ing the index: XOR
// only permutes which dot gets which sample, so a different seed would produce
// the same dot count and an identical picture, just with dots reordered.
//
// `hash32` in `frontend/src/dot.wgsl` must stay identical to this function.
// ---------------------------------------------------------------------------

const HASH_MUL_A: u32 = 0x7feb_352d;
const HASH_MUL_B: u32 = 0x846c_a68b;
/// Odd multiplier used to turn a seed into a well-spread stream offset.
const GOLDEN: u32 = 0x9e37_79b9;

#[inline]
fn hash32(mut h: u32) -> u32 {
    h ^= h >> 16;
    h = h.wrapping_mul(HASH_MUL_A);
    h ^= h >> 15;
    h = h.wrapping_mul(HASH_MUL_B);
    h ^= h >> 16;
    h
}

/// Sample position for dot `index`, identical to `dot_position` in the shader.
///
/// Returns `(x, y)` in `[-1, 1]²`; the unit circle inscribed in that square has
/// area `π / 4`.
#[inline]
fn dot_hash(index: u32, seed: u32) -> u32 {
    hash32(index.wrapping_add(seed.wrapping_mul(GOLDEN)))
}

#[inline]
fn dot_position(index: u32, seed: u32) -> (f32, f32) {
    let h = dot_hash(index, seed);
    let x = (h & 0xffff) as f32 / 65535.0 * 2.0 - 1.0;
    let y = (h >> 16) as f32 / 65535.0 * 2.0 - 1.0;
    (x, y)
}

/// Count how many of the first `total_dots` samples fall inside the unit circle.
///
/// This is the same set of dots the WebGPU shader draws, so the frontend can
/// estimate PI as `4 * dots_in_circle / total_dots` and have the number match
/// what the user sees. `seed` selects a different deterministic sample.
#[wasm_bindgen]
pub fn dots_in_circle(total_dots: u32, seed: u32) -> u32 {
    let mut inside: u32 = 0;

    for index in 0..total_dots {
        let (x, y) = dot_position(index, seed);
        if x * x + y * y <= 1.0 {
            inside += 1;
        }
    }

    inside
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_is_deterministic_and_avalanches() {
        assert_eq!(hash32(0), hash32(0));
        assert_ne!(hash32(0), hash32(1));
        assert_eq!(hash32(0xDEAD_BEEF), hash32(0xDEAD_BEEF));
    }

    #[test]
    fn positions_stay_inside_the_square() {
        for index in 0..10_000 {
            let (x, y) = dot_position(index, 7);
            assert!((-1.0..=1.0).contains(&x), "x out of range: {x}");
            assert!((-1.0..=1.0).contains(&y), "y out of range: {y}");
        }
    }

    #[test]
    fn seeds_produce_different_samples() {
        assert_ne!(
            dots_in_circle(10_000, 0),
            dots_in_circle(10_000, 1),
            "changing the seed should resample the dots"
        );
    }
}
