import shaderSource from "./dot.wgsl?raw";

/** Radius of a dot, in device pixels. The quad it lives in is `2 ×` this. */
const DOT_RADIUS_PX = 1.2;

/** Motion is periodic; wrapping keeps `f32` precision good on long sessions. */
const TIME_WRAP_SECONDS = 600;

const UNIFORM_BYTES = 16;

/** Must match `@workgroup_size` on `count_inside` in `dot.wgsl`. */
const COUNT_WORKGROUP_SIZE = 256;

/**
 * Cap dispatch size; the shader strides over the rest of the dots. This keeps
 * the count pass from creating one workgroup per 256 dots at 4M dots.
 */
const COUNT_MAX_WORKGROUPS = 256;

const COUNT_ARGS_BYTES = 16;
const COUNT_RESULT_BYTES = 4;

const CLEAR_COLOR: GPUColor = { r: 0.043, g: 0.051, b: 0.078, a: 1 };

const BLEND: GPUBlendState = {
  color: {
    srcFactor: "src-alpha",
    dstFactor: "one-minus-src-alpha",
    operation: "add",
  },
  alpha: {
    srcFactor: "one",
    dstFactor: "one-minus-src-alpha",
    operation: "add",
  },
};

type SampleRequest = {
  totalDots: number;
  seed: number;
  resolve: (inside: number) => void;
  reject: (reason: unknown) => void;
};

export type DotRenderer = {
  /** Number of dots to draw. Positions come from the shader, so this is free. */
  setCount(count: number): void;
  /** Selects a different deterministic sample. */
  setSeed(seed: number): void;
  /**
   * Counts, on the GPU, how many of the current dots fall inside the unit
   * circle. Rejects if a newer request supersedes this one or the renderer is
   * destroyed.
   */
  requestSample(): Promise<number>;
  destroy(): void;
};

/**
 * Sets up a WebGPU render pass that draws `count` bouncing dots and returns
 * handles for changing the count and seed. Positions never leave the GPU: the
 * only per-frame upload is the 16-byte uniform below. Sampling uses a compute
 * pass that shares the shader's sampling functions and reads back one number.
 */
export async function createDotRenderer(
  canvas: HTMLCanvasElement,
): Promise<DotRenderer> {
  if (!navigator.gpu) {
    throw new Error(
      "WebGPU is not available in this browser (navigator.gpu is undefined).",
    );
  }

  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "high-performance",
  });
  if (!adapter) {
    throw new Error("No WebGPU adapter is available on this machine.");
  }

  const device = await adapter.requestDevice();
  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("Could not create a WebGPU context for the canvas.");
  }

  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "opaque" });

  const module = device.createShaderModule({
    label: "dot field shader",
    code: shaderSource,
  });

  const pipeline = device.createRenderPipeline({
    label: "dot field",
    layout: "auto",
    // No vertex buffers: each dot is an instance of a two-triangle quad whose
    // corner comes from `vertex_index` and whose position comes from
    // `instance_index`.
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format, blend: BLEND }] },
    primitive: { topology: "triangle-list" },
  });

  // The compute pass shares the shader module, so it calls the exact same
  // `dot_position` used to place the dots.
  const countPipeline = device.createComputePipeline({
    label: "dot counting",
    layout: "auto",
    compute: { module, entryPoint: "count_inside" },
  });

  const uniformBuffer = device.createBuffer({
    label: "dot uniforms",
    size: UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const countArgsBuffer = device.createBuffer({
    label: "dot count arguments",
    size: COUNT_ARGS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const countResultBuffer = device.createBuffer({
    label: "dot count result",
    size: COUNT_RESULT_BYTES,
    usage:
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.COPY_DST,
  });

  const countReadbackBuffer = device.createBuffer({
    label: "dot count readback",
    size: COUNT_RESULT_BYTES,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  const uniformBytes = new ArrayBuffer(UNIFORM_BYTES);
  const uniformFloats = new Float32Array(uniformBytes);
  const uniformUints = new Uint32Array(uniformBytes);

  const countArgsBytes = new ArrayBuffer(COUNT_ARGS_BYTES);
  const countArgsUints = new Uint32Array(countArgsBytes);
  const zeroCount = new Uint32Array(1);

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  const countBindGroup = device.createBindGroup({
    label: "dot counting",
    layout: countPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 1, resource: { buffer: countArgsBuffer } },
      { binding: 2, resource: { buffer: countResultBuffer } },
    ],
  });

  let count = 0;
  let seed = 0;
  let elapsed = 0;
  let lastFrame = performance.now();
  let requestId = 0;
  let destroyed = false;
  let pendingSample: SampleRequest | null = null;
  let sampling = false;

  void device.lost.then((info) => {
    if (!destroyed) {
      console.error(`WebGPU device lost: ${info.message}`);
    }
  });

  const runPendingSample = async () => {
    if (sampling || !pendingSample) return;

    sampling = true;
    const request = pendingSample;
    pendingSample = null;

    try {
      if (request.totalDots === 0) {
        request.resolve(0);
        return;
      }

      countArgsUints[0] = request.totalDots >>> 0;
      countArgsUints[1] = request.seed >>> 0;
      countArgsUints[2] = 0;
      countArgsUints[3] = 0;

      device.queue.writeBuffer(countArgsBuffer, 0, countArgsBytes);
      device.queue.writeBuffer(countResultBuffer, 0, zeroCount);

      const encoder = device.createCommandEncoder({ label: "count dots" });
      const pass = encoder.beginComputePass();
      pass.setPipeline(countPipeline);
      pass.setBindGroup(0, countBindGroup);
      pass.dispatchWorkgroups(
        Math.min(
          COUNT_MAX_WORKGROUPS,
          Math.ceil(request.totalDots / COUNT_WORKGROUP_SIZE),
        ),
      );
      pass.end();
      encoder.copyBufferToBuffer(
        countResultBuffer,
        0,
        countReadbackBuffer,
        0,
        COUNT_RESULT_BYTES,
      );
      device.queue.submit([encoder.finish()]);

      await countReadbackBuffer.mapAsync(GPUMapMode.READ);
      const inside = new Uint32Array(countReadbackBuffer.getMappedRange())[0];
      countReadbackBuffer.unmap();
      request.resolve(inside);
    } catch (error) {
      request.reject(error);
    } finally {
      sampling = false;
      void runPendingSample();
    }
  };

  const requestSample = () => {
    if (destroyed) {
      return Promise.reject(new Error("The dot renderer has been destroyed."));
    }

    return new Promise<number>((resolve, reject) => {
      pendingSample?.reject(
        new Error("A newer sample request replaced this one."),
      );
      pendingSample = { totalDots: count, seed, resolve, reject };
      void runPendingSample();
    });
  };

  const resizeToDisplaySize = () => {
    // Dot fields are fill-rate bound, so the backing store stays at CSS pixels
    // instead of being quadrupled by devicePixelRatio.
    const width = Math.max(1, Math.round(canvas.clientWidth));
    const height = Math.max(1, Math.round(canvas.clientHeight));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return { width, height };
  };

  const frame = (now: number) => {
    if (destroyed) return;

    const delta = Math.min(Math.max((now - lastFrame) / 1000, 0), 0.1);
    lastFrame = now;
    elapsed = (elapsed + delta) % TIME_WRAP_SECONDS;

    const { width, height } = resizeToDisplaySize();

    uniformFloats[0] = elapsed;
    uniformFloats[1] = width / height;
    // Half-extent of the quad in clip-space x units: 1px = 2 / width.
    uniformFloats[2] = (DOT_RADIUS_PX * 2) / width;
    uniformUints[3] = seed >>> 0;
    device.queue.writeBuffer(uniformBuffer, 0, uniformBytes);

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: context.getCurrentTexture().createView(),
          clearValue: CLEAR_COLOR,
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(6, count);
    pass.end();
    device.queue.submit([encoder.finish()]);

    requestId = requestAnimationFrame(frame);
  };

  requestId = requestAnimationFrame(frame);

  return {
    setCount(nextCount: number) {
      count = Math.max(0, Math.floor(nextCount));
    },
    setSeed(nextSeed: number) {
      seed = nextSeed >>> 0;
    },
    requestSample,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(requestId);
      pendingSample?.reject(new Error("The dot renderer has been destroyed."));
      pendingSample = null;
      uniformBuffer.destroy();
      countArgsBuffer.destroy();
      countResultBuffer.destroy();
      countReadbackBuffer.destroy();
      device.destroy();
    },
  };
}
