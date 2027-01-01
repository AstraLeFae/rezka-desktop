// Small helpers shared by all screens.
export const $ = (s, root = document) => root.querySelector(s);

/** h("button.btn", {onclick}, "text", node): text always goes in as text, never as HTML. */
export function h(spec, props, ...kids) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat().filter((k) => k != null && k !== false));
  return el;
}

const PATHS = {
  home: '<path d="M3.5 11 12 4l8.5 7v8a1.5 1.5 0 0 1-1.5 1.5h-4.5V15h-5v5.5H5A1.5 1.5 0 0 1 3.5 19z"/>',
  grid: '<rect x="4" y="4" width="6.5" height="9" rx="1.8"/><rect x="13.5" y="4" width="6.5" height="5.5" rx="1.8"/><rect x="4" y="16" width="6.5" height="4" rx="1.6"/><rect x="13.5" y="12.5" width="6.5" height="7.5" rx="1.8"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.6-5.9L4 8.5M4 4v4.5h4.5M12 8v4.3l3 1.8"/>',
  settings: '<path d="M4 7h9M17.5 7H20M4 17h2.5M11 17h9"/><circle cx="15.2" cy="7" r="2.3"/><circle cx="8.8" cy="17" r="2.3"/>',
  play: '<path class="f" d="M7 4.8v14.4L19 12z"/>',
  pause: '<path class="f" d="M7 5h3v14H7zM14 5h3v14h-3z"/>',
  back: '<path d="M19 12H5.5M11.5 5.5 5 12l6.5 6.5"/>',
  left: '<path d="m14.5 6-6 6 6 6"/>', right: '<path d="m9.5 6 6 6-6 6"/>',
  next: '<path class="f" d="M5 5.5v13l9.5-6.5z"/><path d="M18 5.5v13"/>',
  prev: '<path class="f" d="M19 5.5v13L9.5 12z"/><path d="M6 5.5v13"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>', check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  volume: '<path class="f" d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/>',
  mute: '<path class="f" d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
  full: '<path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
  pip: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><rect class="f" x="12" y="11.5" width="6" height="5" rx="1"/>',
  subs: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M7 14.5h5M15 14.5h2M7 11h2M12 11h5"/>',
  smooth: '<circle class="f" cx="17" cy="12" r="4.2"/><path d="M10.5 7.8a4.2 4.2 0 0 0 0 8.4M5.8 9a4.2 4.2 0 0 0 0 6"/>',
  magic: '<path class="f" d="M10 4.5l1.7 4.8 4.8 1.7-4.8 1.7L10 17.5l-1.7-4.8L3.5 11l4.8-1.7z"/><path d="M18 14.5v5M15.5 17h5M18.5 4v3.5M16.75 5.75h3.5"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"/>',
  cloud: '<path d="M7 18.5a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 10.6a4 4 0 0 1-.5 7.9M12 13v3.5M12 19.5v.01"/>',
};
export function icon(name) {
  const box = document.createElement("template");
  box.innerHTML = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name]}</svg>`;
  return box.content.firstChild;
}
export function mark(cls) {
  const box = document.createElement("template");
  box.innerHTML = `<svg class="${cls}" viewBox="0 0 100 100" aria-hidden="true"><path d="M24 14 L62 38 L24 66 Z"/><path d="M66 40.5 L86 53 L24 91 L24 71.5 Z"/></svg>`;
  return box.content.firstChild;
}

export async function api(method, body = {}) {
  const res = await fetch("/api/" + method, { method: "POST", body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Неизвестная ошибка");
  return data;
}

export const state = { settings: {}, history: [], media: "", version: "" };
export const media = (url) => (url ? `${state.media}?u=${encodeURIComponent(url)}` : "");
export const titleId = (url) => { try { return new URL(url).pathname; } catch { return url; } };
/** The site a title comes from, by its address. */
export const sourceOf = (url) => { try { return new URL(url).hostname === "animego.me" ? "animego" : ""; } catch { return ""; } };
export const findHistory = (url) => state.history.find((e) => titleId(e.url) === titleId(url));
export const progressOf = (entry, s, e) => entry?.episodes.find((p) => p.season === s && p.episode === e);
export const fraction = (p) => (p?.duration > 0 ? Math.min(1, p.position / p.duration) : 0);
export const finished = (p) => fraction(p) >= 0.95;
export const epName = (s, e) => (s ? `Сезон ${s}, серия ${e}` : "");

export function clock(seconds) {
  const t = Math.max(0, Math.floor(seconds || 0));
  const two = (n) => String(n).padStart(2, "0");
  return t >= 3600 ? `${Math.floor(t / 3600)}:${two(Math.floor(t / 60) % 60)}:${two(t % 60)}` : `${Math.floor(t / 60)}:${two(t % 60)}`;
}

export function toast(text, action, run) {
  const el = h("div.toast", null, text, action && h("button", { onclick: () => { run(); hide(); } }, action));
  const hide = () => { el.classList.add("out"); setTimeout(() => el.remove(), 260); };
  $("#toasts").append(el);
  setTimeout(hide, action ? 6000 : 3500);
}

export async function saveSettings(change) {
  state.settings = await api("settings", { settings: { ...state.settings, ...change } });
  applyMotion();
}
export function applyMotion() {
  const calm = !state.settings.motion || matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.documentElement.classList.toggle("calm", calm);
}

// Colour of a cover: average of the pixels, the vivid ones count more.
const colours = new Map();
export function colourOf(img) {
  if (colours.has(img.src)) return colours.get(img.src);
  let out = null;
  try {
    const c = Object.assign(document.createElement("canvas"), { width: 24, height: 36 });
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0, 24, 36);
    const d = g.getImageData(0, 0, 24, 36).data;
    const half = (from, to) => {
      let r = 0, gr = 0, b = 0, n = 0;
      for (let i = from; i < to; i += 4) {
        const hi = Math.max(d[i], d[i + 1], d[i + 2]), lo = Math.min(d[i], d[i + 1], d[i + 2]);
        const w = 0.02 + ((hi - lo) / 255) ** 2 * (hi / 255);
        r += d[i] * w; gr += d[i + 1] * w; b += d[i + 2] * w; n += w;
      }
      const k = Math.min(1.35, 170 / Math.max(r / n, gr / n, b / n, 1));
      return `rgb(${[r, gr, b].map((v) => Math.round((v / n) * k)).join(" ")})`;
    };
    out = [half(0, d.length / 2), half(d.length / 2, d.length)];
  } catch { /* the cover did not load */ }
  colours.set(img.src, out);
  return out;
}
/** Lights the page with the colours of a cover. Each light is painted once and fades in over the last one: changing the colours step by step would restyle the whole page on every frame. */
let glowTimer, lit = "";
export function glow(img, delay = 0) {
  clearTimeout(glowTimer);
  glowTimer = setTimeout(() => {
    const c = img?.complete && img.naturalWidth ? colourOf(img) : null;
    if (!c) return;
    img.closest(".poster")?.style.setProperty("--glow", c[0]);
    if (lit === (lit = c.join())) return;
    const box = $("#glow"), light = h("i", { style: { "--glow": c[0], "--glow2": c[1] } }), old = [...box.children];
    box.append(light);
    setTimeout(() => old.forEach((x) => x.remove()), 1150);
  }, delay);
}
