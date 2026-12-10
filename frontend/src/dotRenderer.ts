import shaderSource from './dot.wgsl?raw'

/** Radius of a dot, in device pixels. The quad it lives in is `2 ×` this. */
const DOT_RADIUS_PX = 1.2

/** Motion is periodic; wrapping keeps `f32` precision good on long sessions. */
const TIME_WRAP_SECONDS = 600

const UNIFORM_BYTES = 16

const CLEAR_COLOR: GPUColor = { r: 0.043, g: 0.051, b: 0.078, a: 1 }

const BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
}

export type DotRenderer = {
  /** Number of dots to draw. Positions come from the shader, so this is free. */
  setCount(count: number): void
  /** Selects a different deterministic sample. */
  setSeed(seed: number): void
  destroy(): void
}

/**
 * Sets up a WebGPU render pass that draws `count` bouncing dots and returns
 * handles for changing the count and seed. Positions never leave the GPU: the
 * only per-frame upload is the 16-byte uniform below.
 */
export async function createDotRenderer(canvas: HTMLCanvasElement): Promise<DotRenderer> {
  if (!navigator.gpu) {
    throw new Error('WebGPU is not available in this browser (navigator.gpu is undefined).')
  }

  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
  if (!adapter) {
    throw new Error('No WebGPU adapter is available on this machine.')
  }

  const device = await adapter.requestDevice()
  const context = canvas.getContext('webgpu')
  if (!context) {
    throw new Error('Could not create a WebGPU context for the canvas.')
  }

  const format = navigator.gpu.getPreferredCanvasFormat()
  context.configure({ device, format, alphaMode: 'opaque' })

  const module = device.createShaderModule({ label: 'dot field shader', code: shaderSource })

  const pipeline = device.createRenderPipeline({
    label: 'dot field',
    layout: 'auto',
    // No vertex buffers: each dot is an instance of a two-triangle quad whose
    // corner comes from `vertex_index` and whose position comes from
    // `instance_index`.
    vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format, blend: BLEND }] },
    primitive: { topology: 'triangle-list' },
  })

  const uniformBuffer = device.createBuffer({
    label: 'dot uniforms',
    size: UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  const uniformBytes = new ArrayBuffer(UNIFORM_BYTES)
  const uniformFloats = new Float32Array(uniformBytes)
  const uniformUints = new Uint32Array(uniformBytes)

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  })

  let count = 0
  let seed = 0
  let elapsed = 0
  let lastFrame = performance.now()
  let requestId = 0
  let destroyed = false

  void device.lost.then((info) => {
    if (!destroyed) {
      console.error(`WebGPU device lost: ${info.message}`)
    }
  })

  const resizeToDisplaySize = () => {
    // Dot fields are fill-rate bound, so the backing store stays at CSS pixels
    // instead of being quadrupled by devicePixelRatio.
    const width = Math.max(1, Math.round(canvas.clientWidth))
    const height = Math.max(1, Math.round(canvas.clientHeight))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    return { width, height }
  }

  const frame = (now: number) => {
    if (destroyed) return

    const delta = Math.min(Math.max((now - lastFrame) / 1000, 0), 0.1)
    lastFrame = now
    elapsed = (elapsed + delta) % TIME_WRAP_SECONDS

    const { width, height } = resizeToDisplaySize()

    uniformFloats[0] = elapsed
    uniformFloats[1] = width / height
    // Half-extent of the quad in clip-space x units: 1px = 2 / width.
    uniformFloats[2] = (DOT_RADIUS_PX * 2) / width
    uniformUints[3] = seed >>> 0
    device.queue.writeBuffer(uniformBuffer, 0, uniformBytes)

    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: context.getCurrentTexture().createView(),
          clearValue: CLEAR_COLOR,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    })
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, bindGroup)
    pass.draw(6, count)
    pass.end()
    device.queue.submit([encoder.finish()])

    requestId = requestAnimationFrame(frame)
  }

  requestId = requestAnimationFrame(frame)

  return {
    setCount(nextCount: number) {
      count = Math.max(0, Math.floor(nextCount))
    },
    setSeed(nextSeed: number) {
      seed = nextSeed >>> 0
    },
    destroy() {
      destroyed = true
      cancelAnimationFrame(requestId)
      uniformBuffer.destroy()
      device.destroy()
    },
  }
}
