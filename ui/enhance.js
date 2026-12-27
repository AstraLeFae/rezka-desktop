// Picture enhancement on the graphics card (WebGPU): video frame -> neural network that
// doubles the size -> scaling to the window -> sharpening. See MODES for what each one uses.
//
// ArtCNN (c) 2024 João Chrisóstomo, Anime4K-WebGPU (c) Anime4KWebBoost, EASU and RCAS from
// AMD FidelityFX FSR 1 (c) 2021 Advanced Micro Devices: all under the MIT license.

import { Motion } from "./motion.js";

export const MODES = {
  // Done by the video driver on the way to the screen; player.css lets it at the picture or keeps
  // it off. The name comes from modes(): "rtx" stands for whatever driver there is.
  rtx: { driver: true },
  sharp: { name: "Чётче", about: "для всего, почти не грузит видеокарту", sharp: 0.5 },
  film: { name: "Нейросеть", about: "для фильмов и сериалов", net: "artcnn-ds", sharp: 0.3 },
  anime: { name: "Аниме", about: "нейросеть, чёткие линии", anime4k: "ModeA", sharp: 0 },
};

// The engine knows how to ask these drivers. There is no such path for AMD in it, so AMD cards
// get no driver mode. Whether it is switched on in the driver can't be read from here.
const DRIVERS = [
  [/NVIDIA.*RTX/, { name: "RTX Video", about: "от NVIDIA, лучше всего для фильмов", hint: ["Нет разницы? Включите в приложении NVIDIA:", "Система → Видео → Super Resolution"] }],
  [/Intel/, { name: "Улучшение Intel", about: "силами драйвера, ещё не проверено", hint: ["Нет разницы? Обновите драйвер Intel,", "а ноутбук подключите к розетке"] }],
];
let list = null;
/** The modes this computer can offer, by the name of the card that draws the window. */
export function modes() {
  if (list) return list;
  const gl = document.createElement("canvas").getContext("webgl");
  const info = gl?.getExtension("WEBGL_debug_renderer_info");
  const card = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  const { rtx, ...ours } = MODES;
  const driver = DRIVERS.find(([re]) => re.test(card))?.[1];
  if (/AMD|Radeon/.test(card)) ours.sharp = { ...ours.sharp, about: "по методу AMD FSR, почти не грузит видеокарту" };
  return (list = driver ? { rtx: { ...rtx, ...driver }, ...ours } : ours);
}

const VERTEX = `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1) * 4 - 1, f32(i >> 1) * 4 - 1, 0, 1);
}
fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
`;

/**
 * One layer of ArtCNN: 3x3 convolution, 32 channels kept as 8 layers of a texture.
 * The weights go into the code as numbers: several times faster than reading them from a buffer.
 */
const conv = ({ i, half, weights }) => {
  const first = i === 0, last = i === 6, ins = first ? 1 : 8, outs = last ? 1 : 8;
  let at = 0;
  const take = (n) => Array.from(weights.subarray(at, (at += n)), (x) => x.toPrecision(5)).join();
  const sums = Array.from({ length: outs }, (_, o) => {
    let code = "  var r = V(0);\n";
    for (let k = 0; k < ins; k++) for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) code += `  r += ${first ? "V" : "mat4x4<F>"}(${take(first ? 4 : 16)}) * v${k}${y}${x};\n`;
    code += `  r += V(${take(4)});\n`;
    return `  {\n${code}  textureStore(dst, at.xy, ${o}, vec4f(${i > 0 && i < 5 ? "max(r, V(0))" : "r"}));\n  }`;
  }).join("\n");
  let reads = "";
  for (let k = 0; k < ins; k++) for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) reads += `  let v${k}${y}${x} = inp[${k}][l.y + ${y}][l.x + ${x}];\n`;
  return `${half ? "enable f16;" : ""}
alias F = ${half ? "f16" : "f32"};
alias V = vec4<F>;
@group(0) @binding(0) var src: ${first ? "texture_2d<f32>" : "texture_2d_array<f32>"};
@group(0) @binding(1) var dst: texture_storage_2d_array<rgba16float, write>;
${last ? "@group(0) @binding(2) var skip: texture_2d_array<f32>;" : ""}
var<workgroup> inp: array<array<array<${first ? "F" : "V"}, 10>, 10>, ${ins}>;
@compute @workgroup_size(8, 8) fn main(@builtin(local_invocation_id) l: vec3u, @builtin(workgroup_id) g: vec3u, @builtin(global_invocation_id) at: vec3u) {
  let size = vec2i(textureDimensions(src));
  for (var y = l.y; y < 10; y += 8) { for (var x = l.x; x < 10; x += 8) {
    let p = vec2i(g.xy * 8 + vec2u(x, y)) - 1;
    let inside = all(p >= vec2i(0)) && all(p < size);
    ${first
      ? "inp[0][y][x] = F(select(0.0, dot(textureLoad(src, p, 0).rgb, vec3f(0.2126, 0.7152, 0.0722)), inside));"
      : `for (var k = 0; k < 8; k++) { inp[k][y][x] = V(select(vec4f(0), textureLoad(src, p, k, 0)${last ? " + textureLoad(skip, p, k, 0)" : ""}, inside)); }`}
  } }
  workgroupBarrier();
  if (any(vec2i(at.xy) >= size)) { return; }
${reads}${sums}
}`;
};

/** Puts the doubled brightness on top of the smoothly enlarged colours. */
const MERGE = VERTEX + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var net: texture_2d_array<f32>;
@group(0) @binding(2) var smp: sampler;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let at = vec2u(p.xy);
  let c = textureSampleLevel(src, smp, p.xy / 2 / vec2f(textureDimensions(src)), 0).rgb;
  let y = clamp(textureLoad(net, at / 2, 0, 0)[(at.y & 1) * 2 + (at.x & 1)], 0.0, 1.0);
  return vec4f(clamp(c + y - luma(c), vec3f(0), vec3f(1)), 1);
}`;

/** EASU: enlarges along the edges. When the picture has to shrink, averages instead. */
const SCALE = VERTEX + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var<uniform> size: vec4f;
fn at(p: vec2i) -> vec3f { return textureLoad(src, clamp(p, vec2i(0), vec2i(textureDimensions(src)) - 1), 0).rgb; }
struct Edge { dir: vec2f, len: f32 }
fn edge(e: ptr<function, Edge>, w: f32, a: f32, b: f32, c: f32, d: f32, f: f32) {
  let x = d - b; let y = f - a;
  let lx = clamp(abs(x) / max(max(abs(d - c), abs(c - b)), 1e-5), 0.0, 1.0);
  let ly = clamp(abs(y) / max(max(abs(f - c), abs(c - a)), 1e-5), 0.0, 1.0);
  (*e).dir += vec2f(x, y) * w;
  (*e).len += (lx * lx + ly * ly) * w;
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let full = vec2f(textureDimensions(src));
  let step = full / size.xy;
  if (step.x > 1.001) {
    var sum = vec3f(0);
    for (var y = 0; y < 4; y++) { for (var x = 0; x < 4; x++) {
      sum += textureSampleLevel(src, smp, (p.xy + (vec2f(vec2i(x, y)) - 1.5) / 4) * step / full, 0).rgb;
    } }
    return vec4f(sum / 16, 1);
  }
  let pos = p.xy * step - 0.5;
  let o = vec2i(floor(pos));
  let f = fract(pos);
  var c: array<vec3f, 12>;
  var off = array<vec2i, 12>(vec2i(0, -1), vec2i(1, -1), vec2i(-1, 0), vec2i(0, 0), vec2i(1, 0), vec2i(2, 0),
    vec2i(-1, 1), vec2i(0, 1), vec2i(1, 1), vec2i(2, 1), vec2i(0, 2), vec2i(1, 2));
  var l: array<f32, 12>;
  for (var i = 0; i < 12; i++) { c[i] = at(o + off[i]); l[i] = luma(c[i]) * 2; }
  var e = Edge(vec2f(0), 0);
  edge(&e, (1 - f.x) * (1 - f.y), l[0], l[2], l[3], l[4], l[7]);
  edge(&e, f.x * (1 - f.y), l[1], l[3], l[4], l[5], l[8]);
  edge(&e, (1 - f.x) * f.y, l[3], l[6], l[7], l[8], l[10]);
  edge(&e, f.x * f.y, l[4], l[7], l[8], l[9], l[11]);
  let d2 = dot(e.dir, e.dir);
  var dir = vec2f(1, 0);
  if (d2 > 1.0 / 32768.0) { dir = e.dir / sqrt(d2); }
  let len = e.len * e.len * 0.25;
  let stretch = 1 / max(abs(dir.x), abs(dir.y));
  let len2 = vec2f(1 + (stretch - 1) * len, 1 - 0.5 * len);
  let lob = 0.5 - 0.29 * len;
  let clip = 1 / lob;
  var sum = vec4f(0);
  for (var i = 0; i < 12; i++) {
    let v = vec2f(off[i]) - f;
    let r = vec2f(dot(v, dir), dot(v, vec2f(-dir.y, dir.x))) * len2;
    let q = min(dot(r, r), clip);
    let a = lob * q - 1; let b = 0.4 * q - 1;
    sum += vec4f(c[i], 1) * ((1.5625 * b * b - 0.5625) * a * a);
  }
  let lo = min(min(c[3], c[4]), min(c[7], c[8]));
  let hi = max(max(c[3], c[4]), max(c[7], c[8]));
  return vec4f(clamp(sum.rgb / sum.w, lo, hi), 1);
}`;

/** RCAS sharpening, careful with noise, and a little dither against stripes on smooth skies. */
const SHARPEN = VERTEX + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> size: vec4f; // size.z: strength
fn at(p: vec2i) -> vec3f { return textureLoad(src, clamp(p, vec2i(0), vec2i(textureDimensions(src)) - 1), 0).rgb; }
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(pos.xy);
  let e = at(p);
  let b = at(p - vec2i(0, 1)); let d = at(p - vec2i(1, 0)); let f = at(p + vec2i(1, 0)); let h = at(p + vec2i(0, 1));
  let lo = min(min(b, d), min(f, h)); let hi = max(max(b, d), max(f, h));
  let lb = luma(b); let ld = luma(d); let le = luma(e); let lf = luma(f); let lh = luma(h);
  let range = max(max(max(lb, ld), max(lf, lh)), le) - min(min(min(lb, ld), min(lf, lh)), le);
  let noise = 1 - 0.5 * clamp(abs((lb + ld + lf + lh) / 4 - le) / max(range, 1e-4), 0.0, 1.0);
  let k = max(-lo / max(4 * hi, vec3f(1e-4)), (1 - hi) / min(4 * lo - 4, vec3f(-1e-4)));
  let lobe = clamp(max(k.r, max(k.g, k.b)), -0.1875, 0.0) * size.z * noise;
  let c = (lobe * (b + d + f + h) + e) / (4 * lobe + 1);
  let n = fract(52.9829189 * fract(dot(pos.xy, vec2f(0.06711056, 0.00583715)))) - 0.5;
  return vec4f(c + n / 255, 1);
}`;

const T = { read: 4, copy: 2, store: 8, draw: 16 }; // GPUTextureUsage
const PIXELS_FOR_NET = 1920 * 1088; // a bigger picture has enough detail already

let shared = null;
/** The device lives as long as the window: compiled shaders are reused by the next episode. */
function gpu() {
  return (shared ||= (async () => {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("Видеокарта не поддерживает WebGPU");
    const half = adapter.features.has("shader-f16");
    const device = await adapter.requestDevice({ requiredFeatures: half ? ["shader-f16"] : [] });
    device.lost.then(() => (shared = null));
    return { device, half, pipes: new Map(), format: navigator.gpu.getPreferredCanvasFormat() };
  })().catch((e) => { shared = null; throw e; }));
}

function half2float(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return s * (e ? 2 ** (e - 15) * (1 + m / 1024) : 2 ** -14 * (m / 1024));
}

export class Enhancer {
  /** Builds everything for one size of the picture; draw() is ready when the promise resolves. */
  static async create(canvas, mode, from, to, smooth = false) {
    const e = new Enhancer();
    Object.assign(e, await gpu(), { canvas, from, to, smooth, textures: [], steps: [] });
    try { await e.build(typeof mode === "string" ? MODES[mode] || {} : mode); } catch (err) { e.destroy(); throw err; }
    return e;
  }

  texture(width, height, layers, usage = T.read | T.store | T.draw) {
    const t = this.device.createTexture({ size: [width, height, layers || 1], format: "rgba16float", usage });
    this.textures.push(t);
    return t;
  }
  buffer(data, usage) {
    const b = this.device.createBuffer({ size: data.byteLength, usage: usage | 8 });
    this.device.queue.writeBuffer(b, 0, data);
    this.textures.push(b);
    return b;
  }
  async pipe(key, make) {
    if (!this.pipes.has(key)) this.pipes.set(key, make());
    try { return await this.pipes.get(key); } catch (e) { this.pipes.delete(key); throw e; }
  }
  shader(code) {
    const module = this.device.createShaderModule({ code });
    module.getCompilationInfo().then((x) => x.messages.forEach((m) => m.type === "error" && console.error("shader", m.lineNum, m.message, code.split("\n")[m.lineNum - 1])));
    return module;
  }
  group(pipeline, entries) {
    const view = (x) => (x instanceof GPUTexture ? x.createView() : x instanceof GPUBuffer ? { buffer: x } : x);
    return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: entries.map((x, binding) => ({ binding, resource: view(x) })) });
  }
  /** A step that fills a texture (or the canvas when target is null) with a fragment shader. */
  async pass(name, code, entries, target) {
    const format = target ? "rgba16float" : this.format;
    const pipeline = await this.pipe(name, () => {
      const module = this.shader(code);
      return this.device.createRenderPipelineAsync({ layout: "auto", vertex: { module }, fragment: { module, targets: [{ format }] } });
    });
    const group = this.group(pipeline, entries);
    this.steps.push((enc) => {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: (target || this.context.getCurrentTexture()).createView(), loadOp: "clear", storeOp: "store" }] });
      p.setPipeline(pipeline); p.setBindGroup(0, group); p.draw(3); p.end();
    });
  }

  async build({ net, anime4k, sharp }) {
    const { device, from, to } = this;
    this.input = this.texture(from.width, from.height, 1, T.read | T.copy | T.draw | 1);
    const smp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    let now = this.input;
    if (from.width * from.height <= PIXELS_FOR_NET) {
      if (net) now = await this.artcnn(net, smp);
      if (anime4k) {
        const lib = await loadAnime4K();
        const make = (dev) => new lib[anime4k]({ device: dev, inputTexture: this.input, nativeDimensions: from, targetDimensions: to });
        const preset = make(await this.precompiled(make));
        this.steps.push((enc) => preset.pass(enc));
        now = preset.getOutputTexture();
      }
    }
    this.context = this.canvas.getContext("webgpu");
    if (sharp != null) {
      const size = this.buffer(new Float32Array([to.width, to.height, sharp, 0]), 64);
      const scaled = this.texture(to.width, to.height);
      await this.pass("scale", SCALE, [now, smp, size], scaled);
      const out = this.smooth ? this.texture(to.width, to.height, 1, T.draw | 1) : null;
      await this.pass(out ? "sharpen to texture" : "sharpen", SHARPEN, [scaled, size], out);
      now = out;
    }
    if (this.smooth) await this.film(now);
    this.canvas.width = to.width; this.canvas.height = to.height;
    this.context.configure({ device, format: this.format, alphaMode: "opaque" });
  }

  /**
   * The library compiles its shaders in one go, which freezes the picture for a second or two.
   * So it first runs with a stand-in for the device that only notes the shaders, they compile
   * in the background, and then it gets a device that hands out the finished ones.
   */
  async precompiled(make) {
    const { device } = this, wanted = new Map(), ready = new Map();
    const nothing = new Proxy(() => {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : nothing), apply: () => nothing });
    const idOf = (d) => [d.compute || d.vertex, d.fragment].map((s) => s && s.module.code + s.entryPoint + (s.targets?.[0].format || "")).join();
    const note = (kind) => (d) => { wanted.set(idOf(d), [kind, d]); return nothing; };
    const wrap = (own, rest) => new Proxy(device, { get: (t, k) => own[k] || rest(t, k) });
    const createShaderModule = ({ code }) => ({ code });
    make(wrap({ createShaderModule, createComputePipeline: note("createComputePipelineAsync"), createRenderPipeline: note("createRenderPipelineAsync") },
      (t, k) => (/Layout$/.test(k) ? t[k].bind(t) : nothing)));
    await Promise.all([...wanted].map(async ([id, [kind, d]]) => ready.set(id, await this.pipe(id, () => {
      const real = (s) => s && { ...s, module: this.shader(s.module.code) };
      return device[kind]({ ...d, ...(d.compute ? { compute: real(d.compute) } : { vertex: real(d.vertex), fragment: real(d.fragment) }) });
    }))));
    const give = (d) => ready.get(idOf(d));
    return wrap({
      createShaderModule, createComputePipeline: give, createRenderPipeline: give,
      createTexture: (d) => { const t = device.createTexture(d); this.textures.push(t); return t; },
      createBuffer: (d) => { const b = device.createBuffer(d); this.textures.push(b); return b; },
    }, (t, k) => (typeof t[k] === "function" ? t[k].bind(t) : t[k]));
  }

  async artcnn(name, smp) {
    const { device, half, from: { width, height } } = this;
    const layers = await this.pipe(name, async () => {
      const all = Float32Array.from(new Uint16Array(await (await fetch(name + ".bin")).arrayBuffer()), half2float);
      let at = 0;
      return Promise.all([0, 1, 2, 3, 4, 5, 6].map((i) => {
        const weights = all.subarray(at, (at += 4 * (i === 0 ? 8 * 10 : (i === 6 ? 1 : 8) * 289)));
        return device.createComputePipelineAsync({ layout: "auto", compute: { module: this.shader(conv({ i, half, weights })) } });
      }));
    });
    const skip = this.texture(width, height, 8), a = this.texture(width, height, 8), b = this.texture(width, height, 8), out = this.texture(width, height, 2);
    const groups = layers.map((pipeline, i) => {
      const src = i === 0 ? this.input : i === 1 ? skip : i % 2 ? b : a;
      const dst = i === 0 ? skip : i === 6 ? out : i % 2 ? a : b;
      return this.group(pipeline, i === 6 ? [src, dst, skip] : [src, dst]);
    });
    this.steps.push((enc) => {
      const p = enc.beginComputePass();
      layers.forEach((pipeline, i) => { p.setPipeline(pipeline); p.setBindGroup(0, groups[i]); p.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8)); });
      p.end();
    });
    const merged = this.texture(width * 2, height * 2);
    await this.pass("merge", MERGE, [this.input, out, smp], merged);
    return merged;
  }

  /** Keeps the last three finished pictures and the movement between neighbours. */
  async film(picture) {
    const m = (this.motion = await Motion.create(this.device, { ...this.from, format: this.format }));
    this.picture = picture;
    this.slots = [0, 1, 2].map(() => ({ time: -1, picture: this.texture(picture.width, picture.height, 1, T.read | T.copy), pyramid: m.pyramid(this.input) }));
    this.slots.forEach((s, i) => (s.pair = m.pair(this.slots[(i + 2) % 3].pyramid, s.pyramid))); // from the one before
    this.last = 0;
  }

  draw(source, time = 0) {
    this.device.queue.copyExternalImageToTexture({ source }, { texture: this.input }, [this.from.width, this.from.height]);
    const enc = this.device.createCommandEncoder();
    for (const step of this.steps) step(enc);
    if (this.smooth) {
      const old = this.slots[this.last], s = this.slots[(this.last = (this.last + 1) % 3)];
      enc.copyTextureToTexture({ texture: this.picture }, { texture: s.picture }, [s.picture.width, s.picture.height]);
      const pass = enc.beginComputePass();
      s.pyramid.make(pass);
      s.time = time;
      s.joined = old.time >= 0 && time > old.time && time - old.time < 0.2; // false after a jump
      if (s.joined) s.pair.find(pass);
      pass.end();
    }
    this.device.queue.submit([enc.finish()]);
  }
  /** Shows the moment `time` of the film; without it the newest picture. */
  show(time = Infinity) {
    let i = this.last, s = this.slots[i], old = this.slots[(i + 2) % 3];
    if (s.joined && time < old.time && old.joined) { i = (i + 2) % 3; s = old; old = this.slots[(i + 2) % 3]; }
    const t = s.joined ? Math.min(1, Math.max(0, (time - old.time) / (s.time - old.time))) : 1;
    const enc = this.device.createCommandEncoder();
    this.motion.draw(enc, s.pair, old.picture, s.picture, t, this.context.getCurrentTexture().createView(), this.to.width, this.to.height);
    this.device.queue.submit([enc.finish()]);
  }
  /** Resolves when the graphics card has finished everything sent so far. */
  done() { return this.device.queue.onSubmittedWorkDone(); }
  destroy() { this.motion?.destroy(); for (const t of this.textures) t.destroy(); this.textures = []; this.steps = []; }
}

/**
 * Keeps an enhanced copy of the playing video on a canvas above it. The video itself stays
 * where it was, so with the canvas hidden the original is seen.
 *
 * With `smooth` ("60" or "max", every refresh of the monitor) the canvas shows moments between
 * the real pictures. For that the next one must be known, so it runs `lag` seconds behind.
 */
export class Screen {
  constructor(video, host, onfail, onbusy) {
    Object.assign(this, { video, host, onfail, onbusy, mode: "", smooth: "", lag: 0, run: 0, late: 0, drawn: 0 });
    this.watch = new ResizeObserver(() => { clearTimeout(this.timer); this.timer = setTimeout(() => this.rebuild(), 250); });
    this.watch.observe(host);
    this.next();
  }
  next() { this.frame = this.video.requestVideoFrameCallback((_, meta) => { this.onframe(meta); this.next(); }); }
  /** Whether the canvas has work to do: RTX Video needs the video itself on the screen. */
  get active() { return !!this.smooth || (!!this.mode && !MODES[this.mode].driver); }

  set(mode, smooth = this.smooth) {
    this.mode = modes()[mode] ? mode : "";
    this.smooth = smooth;
    this.late = this.drawn = 0;
    if (!this.active) return this.drop();
    this.rebuild();
  }
  drop() {
    this.run++;
    this.key = "";
    this.canvas?.remove();
    this.engine?.destroy();
    this.canvas = this.engine = null;
    cancelAnimationFrame(this.ticker);
  }
  /** Size of the picture on the screen in real pixels. */
  target() {
    const v = this.video, r = this.host.getBoundingClientRect();
    const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight) * devicePixelRatio;
    return { width: Math.max(2, Math.round(v.videoWidth * k)), height: Math.max(2, Math.round(v.videoHeight * k)) };
  }
  async rebuild() {
    const v = this.video;
    if (!this.active || !v.videoWidth || v.readyState < 2) return;
    const from = { width: v.videoWidth, height: v.videoHeight }, to = this.target();
    const key = [this.mode, !!this.smooth, from.width, from.height, to.width, to.height].join();
    if (key === this.key) return;
    this.key = key;
    const mine = ++this.run, canvas = document.createElement("canvas");
    let engine;
    canvas.className = "screen off";
    this.onbusy(true); // the very first start on a computer can take several seconds
    try {
      engine = await Enhancer.create(canvas, this.mode, from, to, !!this.smooth);
      if (mine === this.run) {
        // The first frame compiles the shaders, so the old picture stays until it is done.
        this.video.after(canvas);
        engine.draw(v);
        if (engine.smooth) engine.show();
        await engine.done();
      }
      if (mine !== this.run) { engine.destroy(); canvas.remove(); return; }
      this.canvas?.remove();
      this.engine?.destroy();
      Object.assign(this, { canvas, engine, from, to, busy: false, late: 0, drawn: 0 });
      if (v.videoWidth === from.width) engine.draw(v, v.currentTime);
      if (engine.smooth) { this.offset = null; this.waiting = 0; engine.show(); this.tick(); }
      canvas.classList.remove("off");
    } catch (e) {
      engine?.destroy();
      canvas.remove();
      if (mine === this.run) this.fail(e.message);
    } finally {
      if (mine === this.run || !this.active) this.onbusy(false);
    }
  }
  /** Runs with the monitor and shows the moment of the film that is due now. */
  tick() {
    cancelAnimationFrame(this.ticker);
    let before = 0, step = 8, due = 0;
    const loop = (now) => {
      this.ticker = requestAnimationFrame(loop);
      const e = this.engine, v = this.video;
      if (!e?.smooth) return cancelAnimationFrame(this.ticker);
      if (now - before < 40) step += (now - before - step) / 20;
      before = now;
      if (this.canvas.classList.contains("off") || this.waiting > 2) return;
      if (v.paused || v.seeking || this.offset == null) {
        if (this.still === e.slots[e.last].time) return;
        this.still = e.slots[e.last].time;
        return e.show();
      }
      this.still = null;
      if (this.smooth === "60") {
        if (now < due - step / 2) return;
        due = now - due > 50 ? now + 1000 / 60 : due + 1000 / 60;
      }
      this.waiting++;
      this.shown = (this.shown || 0) + 1;
      try { e.show(((now - this.offset) * v.playbackRate) / 1000 - this.lag * v.playbackRate); } catch (err) { return this.fail(err.message); }
      e.done().then(() => this.waiting--, () => {});
    };
    this.ticker = requestAnimationFrame(loop);
  }
  /** Ties the time of the film to the clock; single callbacks are off by a refresh or so. */
  sync(meta) {
    const rate = this.video.playbackRate, at = meta.expectedDisplayTime - (meta.mediaTime * 1000) / rate;
    const length = (meta.mediaTime - this.media) / rate;
    this.media = meta.mediaTime;
    if (this.offset == null || rate !== this.rate || Math.abs(at - this.offset) > 60) { this.offset = at; this.rate = rate; this.lag = 0.045; }
    else this.offset += (at - this.offset) * 0.08;
    if (length > 0.01 && length < 0.07) this.lag += (length + 0.004 - this.lag) * 0.1;
  }
  onframe(meta) {
    const v = this.video, e = this.engine;
    if (!this.active) return;
    if (!e || v.videoWidth !== this.from.width || v.videoHeight !== this.from.height) {
      this.canvas?.classList.add("off"); // the quality has changed: original until the new one is ready
      return void this.rebuild();
    }
    this.drawn++;
    if (this.busy) this.late++;
    else {
      this.busy = true;
      if (e.smooth) this.sync(meta);
      try { e.draw(v, meta.mediaTime); } catch (err) { return this.fail(err.message); }
      e.done().then(() => (this.busy = false), () => {});
    }
    if (this.drawn < 120) return;
    if (this.late > 40) this.fail("Видеокарта не успевает, улучшение картинки выключено");
    this.late = this.drawn = 0;
  }
  fail(text) {
    if (this.smooth && this.engine) { this.set(this.mode, ""); return this.onfail("Видеокарта не успевает, плавность выключена"); }
    this.set("", "");
    this.onfail(text);
  }
  close() {
    this.mode = this.smooth = "";
    this.video.cancelVideoFrameCallback(this.frame);
    this.watch.disconnect();
    clearTimeout(this.timer);
    this.drop();
  }
}

let anime4k = null;
const loadAnime4K = () => (anime4k ||= new Promise((ok, fail) => {
  const s = document.createElement("script");
  s.src = "anime4k.js";
  s.onload = () => ok(window["anime4k-webgpu"]);
  s.onerror = () => { anime4k = null; fail(new Error("Не удалось загрузить Anime4K")); };
  document.head.append(s);
}));
