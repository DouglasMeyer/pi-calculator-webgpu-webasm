// Dots are generated entirely on the GPU: dot `i` is placed by hashing
// `i ^ seed` and animated by folding a straight-line path back inside the
// square. The only data sent per frame is the 16-byte uniform below, so the
// dot count is limited by fill rate rather than by upload bandwidth.
//
// `hash32` and `dot_position` must stay identical to their counterparts in
// `rust-crate/src/lib.rs`, which counts the same dots to estimate PI.

struct Uniforms {
    time: f32,
    aspect: f32,
    size: f32,
    seed: u32,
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

fn dot_hash(index: u32) -> u32 {
    // Seed shifts the hash stream; see the note in rust-crate/src/lib.rs.
    return hash32(index + u.seed * 0x9e3779b9u);
}

fn dot_position(index: u32) -> vec2<f32> {
    let h = dot_hash(index);
    return vec2<f32>(f32(h & 0xffffu), f32(h >> 16u)) / 65535.0 * 2.0 - 1.0;
}

struct VertexOutput {
    @builtin(position) clip: vec4<f32>,
    @location(0) local: vec2<f32>,
    @location(1) inside: f32,
}

@vertex
fn vs(
    @builtin(vertex_index) vertex_index: u32,
    @builtin(instance_index) instance_index: u32,
) -> VertexOutput {
    let start = dot_position(instance_index);

    // A second hash gives each dot its own direction and speed.
    let motion = hash32(dot_hash(instance_index) ^ 0x9e3779b9u);
    let angle = f32(motion & 0xffffu) / 65535.0 * 6.2831853;
    let speed = mix(0.35, 1.0, f32(motion >> 16u) / 65535.0);
    let velocity = vec2<f32>(cos(angle), sin(angle)) * speed;

    // Ping-pong: a straight line folded back on itself inside [-1, 1]².
    // At time 0 this returns `start`; the path reflects at each wall.
    let pos = 1.0 - 4.0 * abs(fract((start + velocity * u.time + 1.0) * 0.25) - 0.5);

    // Two triangles forming a quad around the dot, so the dot size is not
    // limited by the point-size support of the platform.
    var corners = array<vec2<f32>, 6>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(1.0, -1.0),
        vec2<f32>(-1.0, 1.0),
        vec2<f32>(-1.0, 1.0),
        vec2<f32>(1.0, -1.0),
        vec2<f32>(1.0, 1.0),
    );
    let corner = corners[vertex_index];
    let offset = corner * u.size * vec2<f32>(1.0, u.aspect);

    var out: VertexOutput;
    out.clip = vec4<f32>(pos + offset, 0.0, 1.0);
    out.local = corner;
    // Colour by the dot's *sample* position, not its animated one, so the
    // estimate on the page stays honest while the dots bounce across the edge.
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
