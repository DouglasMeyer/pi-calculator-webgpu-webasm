// Dots are generated entirely on the GPU: dot `i` is placed by hashing a
// seed-shifted index and animated by folding a straight-line path back inside
// the square. The same sampling and animation functions count how many dots
// are inside the circle *on this frame*, so the reported estimate always
// describes the picture on screen. The only per-frame upload is the small
// uniform below, so the dot count is limited by fill rate rather than by upload
// bandwidth.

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
@group(0) @binding(1) var<storage, read_write> inside_count: atomic<u32>;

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

// Where dot `index` is drawn at `time`. Shared by the vertex shader and the
// count pass so the two can never disagree about what is on screen.
fn dot_animated_position(index: u32, seed: u32, time: f32) -> vec2<f32> {
    let h = dot_hash(index, seed);
    let start = dot_position(h);

    // A second hash gives each dot its own direction and speed.
    let random = unpack2x16unorm(hash32(h ^ GOLDEN));
    let angle = random.x * TAU;
    let speed = mix(0.35, 1.0, random.y);
    let velocity = vec2<f32>(cos(angle), sin(angle)) * speed;

    // Ping-pong: a straight line folded back on itself inside [-1, 1]².
    // At time 0 this returns `start`; the path reflects at each wall.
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

    // Two triangles forming a quad around the dot, so the dot size is not
    // limited by the point-size support of the platform.
    let corners = array<vec2<f32>, 6>(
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

// Reuses `dot_animated_position`, so the count is taken from exactly the frame
// the vertex shader draws. Invocations stride over the dot range and add their
// local total once, which keeps global atomic traffic low at large counts.
const COUNT_WORKGROUP_SIZE: u32 = 256u;

@compute @workgroup_size(COUNT_WORKGROUP_SIZE)
fn count_inside(
    @builtin(global_invocation_id) id: vec3<u32>,
    @builtin(num_workgroups) groups: vec3<u32>,
) {
    let stride = COUNT_WORKGROUP_SIZE * groups.x;
    var inside = 0u;

    for (var index = id.x; index < u.total_dots; index += stride) {
        let sample = dot_animated_position(index, u.seed, u.time);
        if (dot(sample, sample) <= 1.0) {
            inside += 1u;
        }
    }

    if (inside > 0u) {
        atomicAdd(&inside_count, inside);
    }
}
