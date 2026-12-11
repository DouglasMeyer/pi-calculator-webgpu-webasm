use wasm_bindgen::prelude::*;

/// Initialize panic hook for better error messages in the browser console.
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

// ---------------------------------------------------------------------------
// Shared dot maths
//
// These mirror `frontend/src/dot.wgsl` / `src/dot_render.wgsl` exactly. WebGL2
// has no compute shaders, so the fallback counts dots on the CPU; keeping the
// hashing and animation functions identical is what makes that count describe
// the same picture the vertex shader draws.
// ---------------------------------------------------------------------------

const GOLDEN: u32 = 0x9e37_79b9;
const TAU: f32 = std::f32::consts::TAU;

const DOT_RADIUS_PX: f32 = 1.2;
const TIME_WRAP_SECONDS: f32 = 600.0;

const UNIFORM_BYTES: u64 = 32;

/// Dots reduced per frame by the CPU counter. Spreading the sweep across frames
/// keeps the fallback from hitching at the top of the slider range.
const COUNT_CHUNK: u32 = 262_144;

#[inline]
fn hash32(mut h: u32) -> u32 {
    h ^= h >> 16;
    h = h.wrapping_mul(0x7feb_352d);
    h ^= h >> 15;
    h = h.wrapping_mul(0x846c_a68b);
    h ^= h >> 16;
    h
}

#[inline]
fn dot_hash(index: u32, seed: u32) -> u32 {
    hash32(index.wrapping_add(seed.wrapping_mul(GOLDEN)))
}

/// `unpack2x16unorm`, component by component.
#[inline]
fn unorm(value: u32) -> f32 {
    (value & 0xffff) as f32 / 65535.0
}

/// WGSL's `fract` is `x - floor(x)`, unlike Rust's `f32::fract`.
#[inline]
fn fract(value: f32) -> f32 {
    value - value.floor()
}

#[inline]
fn dot_animated_position(index: u32, seed: u32, time: f32) -> (f32, f32) {
    let hash = dot_hash(index, seed);
    let start_x = unorm(hash) * 2.0 - 1.0;
    let start_y = unorm(hash >> 16) * 2.0 - 1.0;

    let random = hash32(hash ^ GOLDEN);
    let angle = unorm(random) * TAU;
    let speed = 0.35 + (1.0 - 0.35) * unorm(random >> 16);
    let velocity_x = angle.cos() * speed;
    let velocity_y = angle.sin() * speed;

    let x = 1.0 - 4.0 * (fract((start_x + velocity_x * time + 1.0) * 0.25) - 0.5).abs();
    let y = 1.0 - 4.0 * (fract((start_y + velocity_y * time + 1.0) * 0.25) - 0.5).abs();
    (x, y)
}

fn js_error(message: impl Into<String>) -> JsValue {
    JsValue::from_str(&message.into())
}

// ---------------------------------------------------------------------------
// WebGL2 renderer
// ---------------------------------------------------------------------------

/// A WebGL2-backed dot field, used when WebGPU is unavailable.
///
/// Construction is async because adapter/device requests go through the
/// browser. JavaScript should drive the animation loop and call [`render`]
/// once per frame; `render` returns a count only when a full CPU sweep has
/// finished.
#[wasm_bindgen]
pub struct WebGlDots {
    canvas: web_sys::HtmlCanvasElement,
    // Kept alive alongside the surface/device it created.
    _instance: wgpu::Instance,
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    pipeline: wgpu::RenderPipeline,
    bind_group: wgpu::BindGroup,
    uniform_buffer: wgpu::Buffer,
    width: u32,
    height: u32,
    count: u32,
    seed: u32,
    // Incremental CPU count. `sweep_time` is frozen at the start of a sweep so
    // every dot in one published count is sampled from the same frame.
    sweep_cursor: u32,
    sweep_inside: u32,
    sweep_time: f32,
    sweep_started: bool,
}

#[wasm_bindgen]
impl WebGlDots {
    pub async fn create(canvas: web_sys::HtmlCanvasElement) -> Result<WebGlDots, JsValue> {
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
            backends: wgpu::Backends::GL,
            ..Default::default()
        });

        let surface = instance
            .create_surface(wgpu::SurfaceTarget::Canvas(canvas.clone()))
            .map_err(|error| js_error(format!("Could not create a WebGL2 surface: {error}")))?;

        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                force_fallback_adapter: false,
                compatible_surface: Some(&surface),
            })
            .await
            .ok_or_else(|| {
                js_error("No WebGL2 adapter is available. The browser may not support WebGL2.")
            })?;

        let (device, queue) = adapter
            .request_device(
                &wgpu::DeviceDescriptor {
                    label: Some("pi webgl device"),
                    required_features: wgpu::Features::empty(),
                    required_limits: wgpu::Limits::downlevel_webgl2_defaults(),
                    memory_hints: wgpu::MemoryHints::default(),
                },
                None,
            )
            .await
            .map_err(|error| js_error(format!("Could not create a WebGL2 device: {error}")))?;

        let width = canvas.client_width().max(1) as u32;
        let height = canvas.client_height().max(1) as u32;
        canvas.set_width(width);
        canvas.set_height(height);

        let mut config = surface
            .get_default_config(&adapter, width, height)
            .ok_or_else(|| js_error("The WebGL2 surface is not supported by this adapter."))?;
        config.usage = wgpu::TextureUsages::RENDER_ATTACHMENT;
        surface.configure(&device, &config);

        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("dot field shader"),
            source: wgpu::ShaderSource::Wgsl(include_str!("dot_render.wgsl").into()),
        });

        // Matches the blend state in `dotRenderer.ts`.
        let blend = wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::SrcAlpha,
                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                operation: wgpu::BlendOperation::Add,
            },
        };

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("dot field"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: config.format,
                    blend: Some(blend),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview: None,
            cache: None,
        });

        let uniform_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("dot uniforms"),
            size: UNIFORM_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("dot uniforms"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform_buffer.as_entire_binding(),
            }],
        });

        Ok(WebGlDots {
            canvas,
            _instance: instance,
            surface,
            device,
            queue,
            config,
            pipeline,
            bind_group,
            uniform_buffer,
            width,
            height,
            count: 0,
            seed: 0,
            sweep_cursor: 0,
            sweep_inside: 0,
            sweep_time: 0.0,
            sweep_started: false,
        })
    }

    /// Number of dots to draw. Positions still come entirely from the shader.
    #[wasm_bindgen(js_name = setCount)]
    pub fn set_count(&mut self, count: u32) {
        if count != self.count {
            self.count = count;
            self.restart_sweep();
        }
    }

    /// Selects a different deterministic sample.
    #[wasm_bindgen(js_name = setSeed)]
    pub fn set_seed(&mut self, seed: u32) {
        if seed != self.seed {
            self.seed = seed;
            self.restart_sweep();
        }
    }

    /// Draws one frame at `time` and, when a full CPU sweep has completed,
    /// returns the number of dots inside the circle.
    pub fn render(&mut self, time: f32) -> Option<u32> {
        let time = time.rem_euclid(TIME_WRAP_SECONDS);
        self.resize();

        let aspect = self.width as f32 / self.height as f32;
        let size = (DOT_RADIUS_PX * 2.0) / self.width as f32;

        let mut uniforms = [0u8; UNIFORM_BYTES as usize];
        uniforms[0..4].copy_from_slice(&time.to_le_bytes());
        uniforms[4..8].copy_from_slice(&aspect.to_le_bytes());
        uniforms[8..12].copy_from_slice(&size.to_le_bytes());
        uniforms[12..16].copy_from_slice(&self.seed.to_le_bytes());
        uniforms[16..20].copy_from_slice(&self.count.to_le_bytes());
        self.queue.write_buffer(&self.uniform_buffer, 0, &uniforms);

        let frame = match self.surface.get_current_texture() {
            Ok(frame) => frame,
            Err(wgpu::SurfaceError::Lost | wgpu::SurfaceError::Outdated) => {
                self.surface.configure(&self.device, &self.config);
                return self.advance_count(time);
            }
            Err(_) => return self.advance_count(time),
        };

        let view = frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("dot field encoder"),
            });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("dot field"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: 0.043,
                            g: 0.051,
                            b: 0.078,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &self.bind_group, &[]);
            pass.draw(0..6, 0..self.count);
        }
        self.queue.submit(Some(encoder.finish()));
        frame.present();

        self.advance_count(time)
    }

    /// Releases the buffers eagerly. Dropping the object releases the rest.
    pub fn destroy(&mut self) {
        self.uniform_buffer.destroy();
    }
}

impl WebGlDots {
    fn restart_sweep(&mut self) {
        self.sweep_cursor = 0;
        self.sweep_inside = 0;
        self.sweep_started = false;
    }

    fn resize(&mut self) {
        let width = self.canvas.client_width().max(1) as u32;
        let height = self.canvas.client_height().max(1) as u32;
        if width == self.width && height == self.height {
            return;
        }

        self.width = width;
        self.height = height;
        self.canvas.set_width(width);
        self.canvas.set_height(height);
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.device, &self.config);
    }

    /// Advances the CPU count by at most [`COUNT_CHUNK`] dots. Returns the
    /// total once all dots have been sampled at `sweep_time`.
    fn advance_count(&mut self, time: f32) -> Option<u32> {
        if self.count == 0 {
            self.restart_sweep();
            return Some(0);
        }

        if !self.sweep_started {
            self.sweep_started = true;
            self.sweep_time = time;
        }

        let end = (self.sweep_cursor + COUNT_CHUNK).min(self.count);
        for index in self.sweep_cursor..end {
            let (x, y) = dot_animated_position(index, self.seed, self.sweep_time);
            if x * x + y * y <= 1.0 {
                self.sweep_inside += 1;
            }
        }
        self.sweep_cursor = end;

        if self.sweep_cursor < self.count {
            return None;
        }

        let inside = self.sweep_inside;
        self.restart_sweep();
        Some(inside)
    }
}
