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

/**
 * Readback buffers kept in flight. `mapAsync` has a few frames of latency, so
 * rotating through several buffers lets the count keep updating without
 * blocking the render loop. When all are busy the count is skipped for a frame.
 */
const COUNT_READBACK_BUFFERS = 3;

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

export type DotRenderer = {
  /** Number of dots to draw. Positions come from the shader, so this is free. */
  setCount(count: number): void;
  /** Selects a different deterministic sample. */
  setSeed(seed: number): void;
  /**
   * Subscribes to the GPU count of dots inside the circle. The listener is
   * called after each frame for which a count was read back. Returns an
   * unsubscribe function.
   */
  onSample(listener: (inside: number) => void): () => void;
  destroy(): void;
};

/**
 * Sets up a WebGPU render pass that draws `count` bouncing dots and returns
 * handles for changing the count and seed. Positions never leave the GPU: the
 * only per-frame uploads are a 16-byte uniform and 16-byte count arguments. A
 * compute pass sharing the shader's animation functions counts the dots inside
 * the circle each frame, and the result is read back without stalling the
 * render loop.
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
  // `dot_animated_position` used to place and colour the dots.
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

  const countReadbackBuffers = Array.from(
    { length: COUNT_READBACK_BUFFERS },
    (_, index) =>
      device.createBuffer({
        label: `dot count readback ${index}`,
        size: COUNT_RESULT_BYTES,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      }),
  );
  const readbackBusy = new Array<boolean>(COUNT_READBACK_BUFFERS).fill(false);

  const uniformBytes = new ArrayBuffer(UNIFORM_BYTES);
  const uniformFloats = new Float32Array(uniformBytes);
  const uniformUints = new Uint32Array(uniformBytes);

  const countArgsBytes = new ArrayBuffer(COUNT_ARGS_BYTES);
  const countArgsUints = new Uint32Array(countArgsBytes);
  const countArgsFloats = new Float32Array(countArgsBytes);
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

  const sampleListeners = new Set<(inside: number) => void>();

  let count = 0;
  let seed = 0;
  let elapsed = 0;
  let lastFrame = performance.now();
  let requestId = 0;
  let destroyed = false;

  void device.lost.then((info) => {
    if (!destroyed) {
      console.error(`WebGPU device lost: ${info.message}`);
    }
  });

  const notifySample = (inside: number) => {
    if (destroyed) return;
    for (const listener of sampleListeners) listener(inside);
  };

  /**
   * Records a count for the current frame into `encoder`, reusing the uniforms
   * already uploaded for the render. Returns the readback slot, or `null` when
   * there is nothing to count or every readback buffer is still in flight.
   */
  const recordCount = (encoder: GPUCommandEncoder): number | null => {
    if (count === 0) {
      notifySample(0);
      return null;
    }

    const slot = readbackBusy.indexOf(false);
    if (slot === -1) return null;

    countArgsUints[0] = count >>> 0;
    countArgsUints[1] = seed >>> 0;
    countArgsFloats[2] = elapsed;
    countArgsUints[3] = 0;
    device.queue.writeBuffer(countArgsBuffer, 0, countArgsBytes);
    device.queue.writeBuffer(countResultBuffer, 0, zeroCount);

    const pass = encoder.beginComputePass({ label: "count dots" });
    pass.setPipeline(countPipeline);
    pass.setBindGroup(0, countBindGroup);
    pass.dispatchWorkgroups(
      Math.min(COUNT_MAX_WORKGROUPS, Math.ceil(count / COUNT_WORKGROUP_SIZE)),
    );
    pass.end();
    encoder.copyBufferToBuffer(
      countResultBuffer,
      0,
      countReadbackBuffers[slot],
      0,
      COUNT_RESULT_BYTES,
    );

    readbackBusy[slot] = true;
    return slot;
  };

  /** Maps a submitted readback slot and publishes its value once it lands. */
  const readCount = (slot: number) => {
    const buffer = countReadbackBuffers[slot];
    void (async () => {
      try {
        await buffer.mapAsync(GPUMapMode.READ);
        const inside = new Uint32Array(buffer.getMappedRange())[0];
        buffer.unmap();
        notifySample(inside);
      } catch {
        // The buffer was destroyed or the device was lost; drop this sample.
      } finally {
        readbackBusy[slot] = false;
      }
    })();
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

    // Count the frame that was just drawn, using the same `elapsed`/`seed`.
    const countSlot = recordCount(encoder);
    device.queue.submit([encoder.finish()]);

    if (countSlot !== null) readCount(countSlot);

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
    onSample(listener: (inside: number) => void) {
      sampleListeners.add(listener);
      return () => {
        sampleListeners.delete(listener);
      };
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(requestId);
      sampleListeners.clear();
      uniformBuffer.destroy();
      countArgsBuffer.destroy();
      countResultBuffer.destroy();
      for (const buffer of countReadbackBuffers) buffer.destroy();
      device.destroy();
    },
  };
}
