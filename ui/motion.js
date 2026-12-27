// Pictures between the real ones, on the graphics card (WebGPU). For two neighbouring frames it
// finds where every small block has moved, from a tiny copy of the picture to a large one, in both
// directions, and then draws any moment between them by moving both frames towards it.

const LEVELS = 5; // copies of the picture: 1/2, 1/4 ... 1/32
const USAGE = { read: 4, copy: 2, store: 8, draw: 16 }; // GPUTextureUsage

const HALVE = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(dst));
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size; let d = 0.5 / size;
  var c = textureSampleLevel(src, smp, uv, 0) * 2;
  c += textureSampleLevel(src, smp, uv + vec2f(d.x, d.y), 0) + textureSampleLevel(src, smp, uv + vec2f(-d.x, d.y), 0);
  c += textureSampleLevel(src, smp, uv + vec2f(d.x, -d.y), 0) + textureSampleLevel(src, smp, uv - d, 0);
  textureStore(dst, id.xy, c / 6);
}`;

// Vectors are kept in pixels of the original picture; one vector per 2x2 pixels of the level.
const SEARCH = `
@group(0) @binding(0) var here: texture_2d<f32>;
@group(0) @binding(1) var there: texture_2d<f32>;
@group(0) @binding(2) var coarse: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var<uniform> u: vec4f; // pixels of the original in one here, first level?
@group(0) @binding(5) var dst: texture_storage_2d<rgba16float, write>;
var<private> own: array<vec3f, 25>;
var<private> at: vec2f;
var<private> size: vec2f;
var<private> guess: vec2f;
fn cost(v: vec2f) -> f32 {
  var s = 0.0;
  for (var i = 0; i < 25; i++) {
    let o = (vec2f(f32(i % 5), f32(i / 5)) - 2) * 1.5;
    s += dot(abs(own[i] - textureSampleLevel(there, smp, (at + o + v) / size, 0).rgb), vec3f(1));
  }
  return s / 75 + 0.0012 * min(length(v - guess), 8.0);
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dst))) { return; }
  size = vec2f(textureDimensions(here));
  at = (vec2f(id.xy) + 0.5) / vec2f(textureDimensions(dst)) * size;
  for (var i = 0; i < 25; i++) { own[i] = textureSampleLevel(here, smp, (at + (vec2f(f32(i % 5), f32(i / 5)) - 2) * 1.5) / size, 0).rgb; }
  var best = vec2f(0); var low = 0.0; var step = 1.0;
  if (u.y > 0.5) {
    low = cost(best) - 0.002;
    for (var y = -4; y <= 4; y++) { for (var x = -5; x <= 5; x++) { let v = vec2f(f32(x), f32(y)); let c = cost(v); if (c < low) { low = c; best = v; } } }
    step = 0.5;
  } else {
    let edge = vec2i(textureDimensions(coarse)) - 1;
    guess = textureSampleLevel(coarse, smp, at / size, 0).xy / u.x;
    best = guess; low = cost(best);
    let zero = cost(vec2f(0)); if (zero < low) { low = zero; best = vec2f(0); }
    let q = vec2i(at / size * vec2f(edge + 1));
    for (var i = 0; i < 9; i++) {
      let v = textureLoad(coarse, clamp(q + vec2i(i % 3 - 1, i / 3 - 1), vec2i(0), edge), 0).xy / u.x;
      let c = cost(v); if (c < low) { low = c; best = v; }
    }
  }
  for (; step > 0.2; step *= 0.5) {
    let start = best;
    for (var i = 0; i < 9; i++) { if (i != 4) { let v = start + step * vec2f(f32(i % 3 - 1), f32(i / 3 - 1)); let c = cost(v); if (c < low) { low = c; best = v; } } }
  }
  textureStore(dst, id.xy, vec4f(best * u.x, low, 0));
}`;

/** Takes the vector most like its neighbours: single wrong ones disappear, edges stay sharp. */
const MEDIAN = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let edge = vec2i(textureDimensions(src)) - 1;
  if (any(vec2i(id.xy) > edge)) { return; }
  var v: array<vec4f, 9>;
  for (var i = 0; i < 9; i++) { v[i] = textureLoad(src, clamp(vec2i(id.xy) + vec2i(i % 3 - 1, i / 3 - 1), vec2i(0), edge), 0); }
  var best = v[4]; var low = 1e9;
  for (var i = 0; i < 9; i++) {
    var s = 0.0;
    for (var j = 0; j < 9; j++) { s += distance(v[i].xy, v[j].xy); }
    if (i == 4) { s *= 0.9; }
    if (s < low) { low = s; best = v[i]; }
  }
  textureStore(dst, id.xy, best);
}`;

/** One number for the whole picture: 1 when the two frames are different scenes. */
const CUT = `
@group(0) @binding(0) var a: texture_2d<f32>;
@group(0) @binding(1) var b: texture_2d<f32>;
@group(0) @binding(2) var flow: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(1) fn main() {
  var raw = 0.0; var left = 0.0;
  for (var y = 0; y < 18; y++) { for (var x = 0; x < 32; x++) {
    let uv = (vec2f(f32(x), f32(y)) + 0.5) / vec2f(32, 18);
    let c = textureSampleLevel(flow, smp, uv, 0).z;
    raw += dot(abs(textureSampleLevel(a, smp, uv, 0).rgb - textureSampleLevel(b, smp, uv, 0).rgb), vec3f(1.0 / 3));
    left += c;
  } }
  raw /= 576; left /= 576;
  // What the movement can't explain: up to 0.005 for neighbours, from 0.024 for different scenes.
  let cut = left > 0.018 || (left > 0.008 && left > 0.4 * raw);
  textureStore(dst, vec2u(0), vec4f(select(0.0, 1.0, cut), raw, left, 0));
}`;

const BETWEEN = `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1) * 4 - 1, f32(i >> 1) * 4 - 1, 0, 1); }
@group(0) @binding(0) var a: texture_2d<f32>;
@group(0) @binding(1) var b: texture_2d<f32>;
@group(0) @binding(2) var sa: texture_2d<f32>;
@group(0) @binding(3) var sb: texture_2d<f32>;
@group(0) @binding(4) var ab: texture_2d<f32>;
@group(0) @binding(5) var ba: texture_2d<f32>;
@group(0) @binding(6) var cut: texture_2d<f32>;
@group(0) @binding(7) var smp: sampler;
@group(0) @binding(8) var<uniform> u: vec4f; // moment 0..1, width and height of the original, size of the target below
@group(0) @binding(9) var<uniform> target_size: vec4f;
fn tex(t: texture_2d<f32>, p: vec2f) -> vec3f { return textureSampleLevel(t, smp, p, 0).rgb; }
fn differ(p: vec2f, q: vec2f) -> f32 {
  let d = 2 / u.yz;
  var s = 2 * dot(abs(tex(sa, p) - tex(sb, q)), vec3f(1));
  s += dot(abs(tex(sa, p + d) - tex(sb, q + d)), vec3f(1)) + dot(abs(tex(sa, p - d) - tex(sb, q - d)), vec3f(1));
  let e = vec2f(d.x, -d.y);
  s += dot(abs(tex(sa, p + e) - tex(sb, q + e)), vec3f(1)) + dot(abs(tex(sa, p - e) - tex(sb, q - e)), vec3f(1));
  return s / 18;
}
fn inside(p: vec2f) -> f32 { return select(0.0, 1.0, all(p >= vec2f(0)) && all(p <= vec2f(1))); }
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let x = pos.xy / target_size.xy; let t = u.x;
  if (t <= 0.001) { return vec4f(tex(a, x), 1); }
  if (t >= 0.999) { return vec4f(tex(b, x), 1); }
  if (textureLoad(cut, vec2i(0), 0).x > 0.5) { return vec4f(select(tex(b, x), tex(a, x), t < 0.5), 1); }
  var sum = vec3f(0); var total = 0.0;
  // The place itself and four near it: near an edge the right movement is often next door.
  for (var i = 0; i < 5; i++) {
    let near = select(vec2f(0), 6 * vec2f(f32(i % 2) * 2 - 1, f32(i / 2 % 2) * 2 - 1) / u.yz, i < 4);
    let bias = select(0.0, 0.006, i < 4);
    var p = x;
    var f = vec2f(0);
    for (var k = 0; k < 3; k++) { f = textureSampleLevel(ab, smp, p + near, 0).xy / u.yz; p = x - t * f; }
    var q = p + f;
    var lost = length((f + textureSampleLevel(ba, smp, q, 0).xy / u.yz) * u.yz);
    var m = mix(t, 0.0, smoothstep(2.0, 6.0, lost) * OCC);
    m = select(m, 1.0, inside(p) < 0.5); m = select(m, 0.0, inside(q) < 0.5);
    var w = exp(-SHARP * (differ(p, q) + bias));
    sum += w * mix(tex(a, p), tex(b, q), m); total += w;
    q = x;
    for (var k = 0; k < 3; k++) { f = textureSampleLevel(ba, smp, q + near, 0).xy / u.yz; q = x - (1 - t) * f; }
    p = q + f;
    lost = length((f + textureSampleLevel(ab, smp, p, 0).xy / u.yz) * u.yz);
    m = mix(t, 1.0, smoothstep(2.0, 6.0, lost) * OCC);
    m = select(m, 1.0, inside(p) < 0.5); m = select(m, 0.0, inside(q) < 0.5);
    w = exp(-SHARP * (differ(p, q) + bias));
    sum += w * mix(tex(a, p), tex(b, q), m); total += w;
  }
  // Things that stand still: captions, logos. Also what is left when no movement fits at all.
  let w = exp(-SHARP * min(differ(x, x) + 0.012, LOST));
  sum += w * mix(tex(a, x), tex(b, x), t); total += w;
  return vec4f(sum / max(total, 1e-20), 1);
}`;

export class Motion {
  /** `format` is what draw() writes to; `width` and `height` are of the original picture. */
  static async create(device, { width, height, format, occ = 0.5, sharp = 60, lost = 0.07 }) {
    const m = new Motion();
    Object.assign(m, { device, width, height, made: [] });
    const compute = (code) => device.createComputePipelineAsync({ layout: "auto", compute: { module: device.createShaderModule({ code }) } });
    const module = device.createShaderModule({ code: BETWEEN.replaceAll("OCC", occ.toFixed(3)).replaceAll("SHARP", sharp.toFixed(1)).replaceAll("LOST", lost.toFixed(3)) });
    const pipes = await Promise.all([HALVE, SEARCH, MEDIAN, CUT].map(compute).concat(
      device.createRenderPipelineAsync({ layout: "auto", vertex: { module }, fragment: { module, targets: [{ format }] } })));
    [m.halve, m.search, m.median, m.cut, m.between] = pipes;
    m.smp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    m.moment = m.buffer(32);
    m.sizes = m.buffer(16);
    m.levels = Array.from({ length: LEVELS }, (_, i) => {
      const u = m.buffer(16);
      device.queue.writeBuffer(u, 0, new Float32Array([2 ** (i + 1), i === LEVELS - 1 ? 1 : 0, 0, 0]));
      return { u, w: Math.ceil(width / 2 ** (i + 1)), h: Math.ceil(height / 2 ** (i + 1)) };
    });
    return m;
  }
  buffer(size) { const b = this.device.createBuffer({ size, usage: 64 | 8 }); this.made.push(b); return b; }
  texture(w, h) {
    const t = this.device.createTexture({ size: [w, h], format: "rgba16float", usage: USAGE.read | USAGE.store });
    this.made.push(t);
    return t;
  }
  group(pipe, list) {
    return this.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: list.map((x, binding) => ({
      binding, resource: x instanceof GPUTexture ? x.createView() : x instanceof GPUBuffer ? { buffer: x } : x })) });
  }

  /** The small copies of one picture. `source` is a texture with the original. */
  pyramid(source) {
    const small = this.levels.map((l) => this.texture(l.w, l.h));
    const groups = small.map((t, i) => this.group(this.halve, [i ? small[i - 1] : source, this.smp, t]));
    return { small, make: (pass) => { pass.setPipeline(this.halve); groups.forEach((g, i) => this.run(pass, g, small[i])); } };
  }
  run(pass, group, out) { pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(out.width / 8), Math.ceil(out.height / 8)); }

  /** Everything needed to find the movement between two pyramids. */
  pair(one, two) {
    const steps = [];
    const way = (here, there) => {
      let last = null;
      for (let i = LEVELS - 1; i >= 0; i--) {
        const l = this.levels[i], raw = this.texture(Math.ceil(l.w / 2), Math.ceil(l.h / 2)), out = this.texture(raw.width, raw.height);
        steps.push([this.search, this.group(this.search, [here.small[i], there.small[i], last || here.small[i], this.smp, l.u, raw]), raw]);
        steps.push([this.median, this.group(this.median, [raw, out]), out]);
        last = out;
      }
      return last;
    };
    const ab = way(one, two), ba = way(two, one), cut = this.texture(1, 1);
    steps.push([this.cut, this.group(this.cut, [one.small[1], two.small[1], ab, this.smp, cut]), cut]);
    return { one, two, ab, ba, cut, find: (pass) => { for (const [pipe, group, out] of steps) { pass.setPipeline(pipe); this.run(pass, group, out); } } };
  }

  /** Draws the moment t (0..1) between pictures a and b (always the same for one pair, of any size) into a view of w x h. */
  draw(enc, pair, a, b, t, view, w, h) {
    this.device.queue.writeBuffer(this.moment, 0, new Float32Array([t, this.width, this.height, 0]));
    this.device.queue.writeBuffer(this.sizes, 0, new Float32Array([w, h, 0, 0]));
    const pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(this.between);
    pass.setBindGroup(0, (pair.group ||= this.group(this.between, [a, b, pair.one.small[0], pair.two.small[0], pair.ab, pair.ba, pair.cut, this.smp, this.moment, this.sizes])));
    pass.draw(3); pass.end();
  }
  destroy() { for (const x of this.made) x.destroy(); this.made = []; }
}
