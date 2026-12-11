// WebGL2 fallback for `frontend/src/dot.wgsl`.
//
// This is the render half of the shader only: WebGL2 has no compute shaders,
// storage buffers or atomics, so the `count_inside` pass is gone. The dots are
// still generated and animated entirely on the GPU; the fallback counts them on
// the CPU in `lib.rs` using the same hash/animation maths.
//
// Keep the hashing and animation functions in sync with `dot.wgsl` and with
// `dot_animated_position` in `lib.rs`.

const GOLDEN: u32 = 0x9e3779b9u;
const TAU: f32 = 6.2831853;

struct Uniforms {
    time: f32,
    aspect: f32,
    size: f32,
    seed: u32,
    total_dots: u32,
    // Pad the struct to 32 bytes for the uniform address space.
    _pad0: u32,
    _pad1: u32,
    _pad2: u32,
}

@group(0) @binding(0) var<uniform> u: Uniforms;

fn hash32(h0: u32) -> u32 {
    var h = h0;
    h ^= h >> 16u;
    h *= 0x7feb352du;
    h ^= h >> 15u;
    h *= 0x846ca68bu;
    h ^= h >> 16u;
    return h;
}

fn dot_hash(index: u32, seed: u32) -> u32 {
    // Seed shifts the hash stream rather than XOR-ing the index: XOR only
    // permutes which dot gets which sample, producing an identical picture.
    return hash32(index + seed * GOLDEN);
}

fn dot_position(hash: u32) -> vec2<f32> {
    return unpack2x16unorm(hash) * 2.0 - 1.0;
}

// Where dot `index` is drawn at `time`.
fn dot_animated_position(index: u32, seed: u32, time: f32) -> vec2<f32> {
    let h = dot_hash(index, seed);
    let start = dot_position(h);

    // A second hash gives each dot its own direction and speed.
    let random = unpack2x16unorm(hash32(h ^ GOLDEN));
    let angle = random.x * TAU;
    let speed = mix(0.35, 1.0, random.y);
    let velocity = vec2<f32>(cos(angle), sin(angle)) * speed;

    // Ping-pong: a straight line folded back on itself inside [-1, 1]².
    return 1.0 - 4.0 * abs(fract((start + velocity * time + 1.0) * 0.25) - 0.5);
}

struct VertexOutput {
    @builtin(position) clip: vec4<f32>,
    @location(0) local: vec2<f32>,
    @location(1) @interpolate(flat) inside: f32,
}

@vertex
fn vs(
    @builtin(vertex_index) vertex_index: u32,
    @builtin(instance_index) instance_index: u32,
) -> VertexOutput {
    let pos = dot_animated_position(instance_index, u.seed, u.time);

    // Corners of the two triangles forming a quad around the dot. Computed with
    // `select` rather than an indexed array so the GLSL ES 3.00 translation is
    // unambiguous.
    let right = vertex_index == 1u || vertex_index == 4u || vertex_index == 5u;
    let top = vertex_index == 2u || vertex_index == 3u || vertex_index == 5u;
    let corner = vec2<f32>(select(-1.0, 1.0, right), select(-1.0, 1.0, top));
    let offset = corner * u.size * vec2<f32>(1.0, u.aspect);

    var out: VertexOutput;
    out.clip = vec4<f32>(pos + offset, 0.0, 1.0);
    out.local = corner;
    // Colour by the dot's animated position, matching the per-frame count.
    out.inside = select(0.0, 1.0, dot(pos, pos) <= 1.0);
    return out;
}

@fragment
fn fs(in: VertexOutput) -> @location(0) vec4<f32> {
    let d = length(in.local);
    if d > 1.0 {
        discard;
    }

    let alpha = (1.0 - smoothstep(0.35, 1.0, d)) * 0.5;
    let outside_color = vec3<f32>(0.35, 0.47, 0.78);
    let inside_color = vec3<f32>(0.50, 0.96, 0.70);
    let color = mix(outside_color, inside_color, in.inside);
    return vec4<f32>(color, alpha);
}
