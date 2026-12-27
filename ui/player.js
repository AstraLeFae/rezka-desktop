import { $, h, icon, mark, api, state, findHistory, progressOf, finished, epName, clock, toast, saveSettings } from "./util.js";
import { Screen, modes } from "./enhance.js";

const box = $("#player"), scrim = $("#scrim");
let session = null;
export const playerOpen = () => !!session;

const resolution = (name) => (/^4k/i.test(name) ? 2160 : /^2k/i.test(name) ? 1440 : parseInt(name) || 0);
/** Exact match, then the best not above the wanted one, then the lowest. */
const AUTO = "auto";
const pickQuality = (list, want) => (want === AUTO ? list[0] : null) || list.find((q) => q.name === want) || list.find((q) => resolution(q.name) <= resolution(want)) || list.at(-1);

const lightLevel = (levels) => Math.max(0, levels.findLastIndex((x) => resolution(x.name) <= 480));

// The start of the episode a title page offers, fetched ahead: the proxy lets the browser
// cache playlists and segments, so the player finds them at once.
let warm = null;
export async function warmUp(url, voice, season, episode) {
  const key = [url, voice, season, episode].join("|");
  if (session || (warm?.key === key && Date.now() - warm.at < 6e5)) return;
  const mine = (warm = { key, at: Date.now(), data: api("stream", { url, voice, season, episode }) });
  try {
    const levels = (await mine.data).qualities.filter((x) => x.hls).reverse();
    if (!levels.length || warm !== mine) return;
    const list = (await (await fetch((state.settings.quality === AUTO ? levels[lightLevel(levels)] : pickQuality([...levels].reverse(), state.settings.quality)).hls)).text()).split("\n");
    const p = progressOf(findHistory(url), season, episode);
    let left = !p || finished(p) ? 0 : p.position / 1000;
    for (let i = 0; i < list.length; i++) {
      if (!list[i].startsWith("#EXTINF:")) continue;
      left -= parseFloat(list[i].slice(8));
      if (left < 0) { if (warm === mine) await (await fetch(list[i + 1])).arrayBuffer(); return; }
    }
  } catch { if (warm === mine) warm = null; }
}
/** A link from the title page works once: a retry must ask the site again. */
function takeWarm(key) {
  const hit = warm?.key === key && Date.now() - warm.at < 6e5 ? warm.data : null;
  warm = null;
  return hit;
}

async function fullscreen(on) {
  const w = window.runtime;
  if (w?.WindowFullscreen) return on ? w.WindowFullscreen() : w.WindowUnfullscreen();
  if (on) return document.documentElement.requestFullscreen?.();
  if (document.fullscreenElement) return document.exitFullscreen();
}

export function openPlayer(o) {
  session?.close(true);
  session = new Session(o);
}

class Session {
  constructor(o) {
    Object.assign(this, o);
    this.order = o.seasons.flatMap((s) => s.episodes.map((e) => [s.number, e]));
    this.abort = new AbortController();
    this.sub = null;
    this.speed = 1;
    this.run = 0;
    this.build();
    this.load(this.startAt(o.restart));
    this.saver = setInterval(() => { this.tuneSound(); if (!this.video.paused) this.save(); }, 5000);
    this.painter = setInterval(() => { this.paint(); this.watchEnd(); }, 90);
  }

  startAt(restart) {
    const p = progressOf(findHistory(this.url), this.season, this.episode);
    return restart || !p || finished(p) ? 0 : p.position / 1000;
  }
  neighbour(step) {
    const i = this.order.findIndex(([s, e]) => s === this.season && e === this.episode);
    return i < 0 ? null : this.order[i + step];
  }

  build() {
    const on = (el, type, fn, opt) => el.addEventListener(type, fn, { signal: this.abort.signal, ...opt });
    const v = (this.video = h("video", { crossorigin: "anonymous", playsinline: true }));
    v.volume = state.settings.volume;
    this.canvas = h("canvas", { width: 32, height: 18 });
    scrim.replaceChildren(this.canvas);
    scrim.className = "";
    scrim.hidden = false;
    this.subs = h("div.subs");
    this.heading = h("p");
    const pb = (name, label, fn, cls = "") => h("button.pb" + cls, { "aria-label": label, title: label, onclick: fn }, icon(name));
    this.playBtn = pb("play", "Пауза (пробел)", () => this.toggle(), ".big");
    this.prevBtn = pb("prev", "Предыдущая серия", () => this.jump(-1));
    this.nextBtn = pb("next", "Следующая серия", () => this.jump(1));
    this.muteBtn = pb("volume", "Без звука (M)", () => (v.muted = !v.muted));
    this.volume = h("input", { type: "range", min: 0, max: 1, step: 0.02, "aria-label": "Громкость" });
    this.time = h("span.time");
    this.quality = h("button.pb", { title: "Качество", onclick: (e) => this.menu(e.currentTarget, "Качество", [
      [h("span", null, "Авто", h("small", null, this.auto && this.playing ? `сейчас ${this.playing}` : "быстрый старт, меньше пауз")), this.auto, () => this.setQuality(null)],
      ...this.data.qualities.map((q) => [q.name, !this.auto && q === this.q, () => this.setQuality(q)])]) }, "…");
    this.speedBtn = h("button.pb", { title: "Скорость", onclick: (e) => this.menu(e.currentTarget, "Скорость", [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((x) => [x + "×", x === this.speed, () => { v.playbackRate = v.defaultPlaybackRate = this.speed = x; this.speedBtn.textContent = x + "×"; }])) }, "1×");
    this.subBtn = pb("subs", "Субтитры", (e) => this.menu(e.currentTarget, "Субтитры", [["Выключены", !this.sub, () => this.setSub(null)], ...this.data.subtitles.map((s) => [s.name, s.name === this.sub, () => this.setSub(s.name)])]));
    this.magicBtn = pb("magic", "Улучшение картинки", (e) => this.menu(e.currentTarget, "Улучшение картинки · опыт", [["", { name: "Выключено" }], ...Object.entries(modes())].map(([id, m]) =>
      [h("span", null, m.name, m.about && h("small", null, m.about)), id === this.screen.mode, () => this.enhance(id)]), ".magic", this.screen.mode && this.magicNote()));
    this.smoothBtn = pb("smooth", "Плавность", (e) => this.menu(e.currentTarget, "Плавность · опыт", [["", "Выключено"], ["60", "60 кадров", "вместо обычных 24"], ["max", "Как у монитора", "сколько умеет экран"]].map(([id, name, about]) =>
      [h("span", null, name, about && h("small", null, about)), id === this.screen.smooth, () => this.smoothness(id)]), ".magic", this.screen.smooth && h("p.note", null, h("kbd", null, "C"), " удерживать: показать оригинал")));
    this.epsBtn = pb("list", "Серии", (e) => this.menu(e.currentTarget, "Серии", this.order.map(([s, n]) => {
      const saved = progressOf(findHistory(this.url), s, n);
      return [epName(s, n), s === this.season && n === this.episode, () => this.open(s, n), finished(saved)];
    }), ".eps"));
    this.scrub = h("div.scrub", { tabindex: 0, role: "slider", "aria-label": "Перемотка" }, h("div.track", null, h("i.buf"), h("i.hov"), h("i.pos")), h("span.knob"), h("span.tip"));
    const controls = h("div.controls", null, this.scrub, h("div.keys-row", null, this.playBtn, this.prevBtn, this.nextBtn, h("div.vol", null, this.muteBtn, this.volume), this.time, h("span.sp"),
      this.epsBtn, this.subBtn, this.speedBtn, this.smoothBtn, this.magicBtn, this.quality, pb("pip", "Картинка в картинке", () => this.pip()), pb("full", "Весь экран (F)", () => this.full())));
    this.top = h("div.top", null, h("button.round", { "aria-label": "Закрыть плеер", onclick: () => this.close() }, icon("back")), h("div", null, h("h2", null, this.title), this.heading));
    box.className = "";
    box.replaceChildren(v, this.subs, h("div.shade"), mark("spin"), this.top, controls);
    box.hidden = false;
    this.screen = new Screen(v, box, (text) => { toast(text); this.lit(); }, (busy) => (this.screen.smooth ? this.smoothBtn : this.magicBtn).classList.toggle("busy", busy));
    this.screen.smooth = state.settings.smooth || "";
    this.enhance(state.settings.enhance || "", true);
    document.body.classList.add("watching");

    on(v, "click", () => { if ($(".menu", box)) return this.closeMenu(); this.toggle(); });
    on(v, "dblclick", () => this.full());
    on(v, "play", () => { this.playBtn.replaceChildren(icon("pause")); this.awake(); });
    on(v, "pause", () => { this.playBtn.replaceChildren(icon("play")); this.awake(); this.save(); });
    on(v, "waiting", () => this.loading(true));
    on(v, "playing", () => this.loading(false));
    on(v, "canplay", () => this.loading(false));
    on(v, "seeking", () => this.hls && this.chooseLevel());
    on(v, "seeked", () => v.readyState > 2 && this.loading(false));
    on(scrim, "click", () => this.close());
    on(v, "timeupdate", () => this.tick());
    on(v, "durationchange", () => this.tick());
    on(v, "progress", () => this.tick());
    on(v, "ended", () => this.ended());
    on(v, "error", () => v.getAttribute("src") && !this.hls && this.failed());
    on(v, "volumechange", () => this.drawVolume());
    on(this.volume, "input", () => { v.muted = false; v.volume = +this.volume.value; });
    this.drawVolume();

    on(box, "pointermove", () => this.awake());
    on(box, "wheel", (e) => { if (e.target.closest(".menu")) return; this.nudgeVolume(e.deltaY < 0 ? 0.05 : -0.05); }, { passive: true });
    on(document, "keydown", (e) => this.key(e));
    on(document, "keyup", (e) => e.code === "KeyC" && this.compare(false));
    on(window, "blur", () => this.compare(false));
    on(window, "mouseup", (e) => e.button === 3 && this.close());
    on(document, "fullscreenchange", () => { if (!window.runtime?.WindowFullscreen) { this.isFull = !!document.fullscreenElement; this.frame(); } });

    const at = (e) => { const r = this.scrub.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
    const hover = (f) => {
      const tip = $(".tip", this.scrub);
      tip.textContent = clock(f * (v.duration || 0));
      tip.style.left = `clamp(28px, ${f * 100}%, calc(100% - 28px))`;
      $(".hov", this.scrub).style.transform = `scaleX(${f})`;
    };
    on(this.scrub, "pointerdown", (e) => { if (!v.duration) return; this.scrub.setPointerCapture(e.pointerId); this.drag = at(e); this.scrub.classList.add("drag"); this.tick(); });
    on(this.scrub, "pointermove", (e) => { hover(at(e)); if (this.drag != null) { this.drag = at(e); this.tick(); } });
    on(this.scrub, "pointerleave", () => ($(".hov", this.scrub).style.transform = "scaleX(0)"));
    const drop = (seek) => { if (this.drag == null) return; if (seek) v.currentTime = this.drag * v.duration; this.drag = null; this.scrub.classList.remove("drag"); this.scrub.blur(); this.tick(); };
    on(this.scrub, "pointerup", () => drop(true));
    on(this.scrub, "pointercancel", () => drop(false));
    this.awake();
  }

  /* loading */
  async load(at) {
    const mine = ++this.run;
    this.data = null;
    this.reset();
    $(".oops", box)?.remove(); $(".upnext", box)?.remove(); this.closeMenu();
    this.loading(true);
    this.heading.textContent = [epName(this.season, this.episode), this.voice.name].filter(Boolean).join(" · ");
    this.prevBtn.disabled = !this.neighbour(-1);
    this.nextBtn.disabled = !this.neighbour(1);
    this.prevBtn.hidden = this.nextBtn.hidden = this.epsBtn.hidden = this.order.length < 2;
    this.quality.disabled = this.subBtn.disabled = true;
    try {
      const ask = { url: this.url, voice: this.voice.index, season: this.season, episode: this.episode };
      const data = await (takeWarm(Object.values(ask).join("|")) || api("stream", ask));
      if (mine !== this.run) return;
      this.data = data;
      this.quality.disabled = false;
      this.subBtn.disabled = !data.subtitles.length;
      for (const s of data.subtitles) {
        const t = h("track", { kind: "subtitles", label: s.name, srclang: s.lang || "und", src: s.url });
        t.addEventListener("load", () => this.drawCue());
        t.track.addEventListener("cuechange", () => this.drawCue());
        this.video.append(t);
      }
      if (!data.subtitles.some((s) => s.name === this.sub)) this.sub = null;
      this.setSub(this.sub);
      this.auto = state.settings.quality === AUTO;
      this.start(pickQuality(data.qualities, state.settings.quality), at);
    } catch (e) {
      if (mine === this.run) this.oops(e.message);
    }
  }

  reset() {
    this.hls?.destroy();
    this.hls = null;
    this.video.removeAttribute("src");
    this.video.replaceChildren();
    this.video.load();
    this.subs.textContent = "";
    this.scrub.style.pointerEvents = "none";
  }

  start(q, at, mp4 = !q.hls || !window.Hls?.isSupported()) {
    this.q = q;
    this.mp4 = mp4;
    this.pending = at;
    this.playing = "";
    this.label();
    this.loading(true);
    this.hls?.destroy();
    this.hls = null;
    const v = this.video;
    v.playbackRate = v.defaultPlaybackRate = this.speed;
    if (mp4) {
      v.src = q.mp4;
    } else {
      this.levels = this.data.qualities.filter((x) => x.hls).reverse();
      this.hls = new Hls({ startPosition: at > 0 ? at : -1, startLevel: this.auto ? this.light() : this.levels.indexOf(q), maxBufferLength: 120, maxBufferSize: 120e6, backBufferLength: 60,
        fragLoadPolicy: { default: { ...Hls.DefaultConfig.fragLoadPolicy.default, maxTimeToFirstByteMs: 30000 } } });
      this.hls.on(Hls.Events.ERROR, (_, e) => {
        if (!e.fatal) return;
        if (e.type === Hls.ErrorTypes.MEDIA_ERROR && !this.recovered) { this.recovered = true; this.hls.recoverMediaError(); } else this.failed();
      });
      // All qualities go in one playlist, so they change without a restart. See chooseLevel.
      const list = this.levels.map((x, i) => `${x.audio ? `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a${i}",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${x.audio}"\n` : ""}#EXT-X-STREAM-INF:BANDWIDTH=${(i + 1) * 1000000}${x.audio ? `,AUDIO="a${i}"` : ""}\n${x.hls}`).join("\n");
      const master = URL.createObjectURL(new Blob(["#EXTM3U\n" + list], { type: "application/vnd.apple.mpegurl" }));
      this.hls.once(Hls.Events.MANIFEST_PARSED, () => { URL.revokeObjectURL(master); this.chooseLevel(); });
      this.hls.on(Hls.Events.FRAG_LOADED, (_, d) => d.frag.type === "main" && this.chooseLevel(d.frag));
      this.hls.on(Hls.Events.LEVEL_SWITCHED, (_, d) => { this.playing = this.levels[d.level]?.name; this.label(); });
      this.hls.loadSource(master);
      this.hls.attachMedia(v);
    }
    v.addEventListener("loadedmetadata", () => {
      if (mp4 && at > 0) v.currentTime = Math.min(at, v.duration - 2);
      this.pending = null;
      this.scrub.style.pointerEvents = "";
    }, { once: true, signal: this.abort.signal });
    v.play().catch(() => {});
  }

  /**
   * A chosen quality never changes by itself. "Auto" starts with a light one, takes the best
   * once there is a reserve and steps down only when that reserve is nearly gone.
   */
  chooseLevel(loaded) {
    if (!this.hls) return;
    const v = this.video, best = this.levels.indexOf(this.q);
    let level = best;
    if (this.auto) {
      let ahead = 0;
      for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) ahead = Math.max(ahead, v.buffered.end(i) - v.currentTime);
      if (loaded && loaded.start <= v.currentTime + ahead + 1) ahead = Math.max(ahead, loaded.start + loaded.duration - v.currentTime);
      level = ahead > 10 ? best : ahead < 5 ? this.light() : this.hls.loadLevel;
    }
    if (level >= 0 && this.hls.loadLevel !== level) this.hls.loadLevel = level;
  }
  label() { this.quality.textContent = this.auto ? "Авто" + (this.playing ? " · " + this.playing : "") : this.q.name; }
  light() { return lightLevel(this.levels); }
  /** null means "auto". */
  setQuality(q) {
    this.auto = !q;
    saveSettings({ quality: q ? q.name : AUTO }).catch(() => {});
    q ||= this.data.qualities[0];
    if (!this.hls || !q.hls) return this.start(q, this.pending ?? this.video.currentTime);
    this.q = q;
    this.label();
    if (this.auto) this.chooseLevel();
    else this.hls.nextLevel = this.levels.indexOf(q); // keeps playing while the new pieces load
  }

  /** Shows the spinner; a long wait gets an explanation and a way out. */
  loading(on) {
    if (on === box.classList.contains("loading")) return;
    box.classList.toggle("loading", on);
    clearTimeout(this.slowTimer);
    $(".slow", box)?.remove();
    if (!on) return;
    this.slowTimer = setTimeout(() => {
      $(".spin", box)?.after(h("div.slow", null, "Видеосервер отвечает медленно, жду…",
        !this.auto && this.hls && h("button.chip", { onclick: () => { $(".slow", box)?.remove(); this.setQuality(null); } }, "Включить «Авто»")));
    }, 8000);
  }

  /** HLS failed: try MP4. That failed too: the link may have expired, so ask the site once more. */
  failed() {
    const at = this.pending ?? this.video.currentTime;
    if (!this.mp4 && this.q.mp4) return this.start(this.q, at, true);
    if (!this.refreshed) { this.refreshed = true; return this.load(at); }
    this.oops("Видео не воспроизводится. Попробуйте другое качество или озвучку.");
  }

  oops(text) {
    const at = this.pending ?? this.video.currentTime;
    this.loading(false);
    $(".oops", box)?.remove();
    this.top.before(h("div.oops", null, h("h2", null, "Не получилось включить"), h("p", null, text),
      h("div.actions", null, h("button.btn.main", { onclick: () => { this.refreshed = this.recovered = false; this.load(at || this.startAt()); } }, "Повторить"),
        h("button.btn", { onclick: () => this.close() }, "Закрыть"))));
  }

  /* picture enhancement */
  // The driver improves only the video itself, and extra frames are drawn over it: one or the other.
  enhance(mode, quiet) {
    const driver = modes()[mode]?.driver;
    if (driver && this.screen.smooth && !quiet) toast("Плавность выключена: вместе с улучшением драйвером она не работает");
    this.apply(mode, driver ? "" : this.screen.smooth, quiet);
  }
  smoothness(smooth) {
    const driver = smooth && modes()[this.screen.mode]?.driver;
    if (driver) toast(`${driver && modes()[this.screen.mode].name} выключено: вместе с плавностью не работает`);
    this.apply(driver ? "" : this.screen.mode, smooth);
  }
  apply(mode, smooth, quiet) {
    this.screen.set(mode, smooth);
    this.lit();
    if (smooth) this.holdSound();
    if (!quiet) saveSettings({ enhance: mode, smooth }).catch(() => {});
  }
  lit() {
    this.magicBtn.classList.toggle("on", !!this.screen.mode);
    this.smoothBtn.classList.toggle("on", !!this.screen.smooth);
    box.classList.toggle("driver", !!modes()[this.screen.mode]?.driver);
    this.tuneSound();
  }
  /** This way to the speakers is late by itself, so only the rest is added. */
  tuneSound() {
    if (this.delay) this.delay.delayTime.value = this.screen.smooth ? Math.max(0, this.screen.lag - this.audio.baseLatency - (this.audio.outputLatency || 0)) : 0;
  }
  /** Extra frames run one real frame late, so the sound waits as long. */
  async holdSound() {
    if (this.audio) return;
    const audio = (this.audio = new AudioContext());
    try {
      await audio.resume();
      if (this.closed || audio.state !== "running") return;
      this.delay = audio.createDelay(0.2);
      audio.createMediaElementSource(this.video).connect(this.delay).connect(audio.destination);
      this.lit();
    } catch { /* the sound stays as it was */ }
  }
  magicNote() {
    const { from, to, engine, mode } = this.screen;
    return h("p.note", null, modes()[mode].driver ? modes()[mode].hint.flatMap((line) => [line, h("br")])
      : engine && [`${from.width}×${from.height} → ${to.width}×${to.height}`, h("br")], h("kbd", null, "C"), " удерживать: показать оригинал");
  }
  compare(on) {
    if (on && !this.screen.canvas && !modes()[this.screen.mode]?.driver) return;
    box.classList.toggle("original", on);
  }

  /* actions */
  open(s, e) {
    this.save();
    this.season = s; this.episode = e;
    this.refreshed = this.recovered = false;
    this.load(this.startAt());
  }
  jump(step) { const to = this.neighbour(step); if (to) this.open(...to); }
  toggle() {
    const v = this.video;
    if (!this.data || $(".oops", box)) return;
    this.flash(v.paused ? "play" : "pause");
    v.paused ? v.play().catch(() => {}) : v.pause();
  }
  seek(by) {
    const v = this.video;
    if (!v.duration) return;
    v.currentTime = Math.min(v.duration - 0.5, Math.max(0, v.currentTime + by));
    this.flash(by < 0 ? "−10" : "+10", by < 0 ? "l" : "r");
    this.awake();
  }
  nudgeVolume(by) {
    const v = this.video;
    v.muted = false;
    v.volume = Math.min(1, Math.max(0, Math.round((v.volume + by) * 100) / 100));
    this.flash(Math.round(v.volume * 100) + "%");
    this.awake();
  }
  flash(what, side) {
    $(".flash", box)?.remove();
    const el = h("div.flash" + (side ? "." + side : ""), null, what === "play" || what === "pause" ? icon(what) : what);
    el.addEventListener("animationend", () => el.remove());
    box.append(el);
  }
  full() { this.isFull = !this.isFull; this.frame(); fullscreen(this.isFull); }
  frame() { for (const el of [box, scrim]) el.classList.toggle("full", !!this.isFull); }
  async pip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await this.video.requestPictureInPicture();
    } catch { /* not ready yet */ }
  }
  setSub(name) {
    this.sub = name;
    for (const t of this.video.textTracks) t.mode = t.label === name ? "hidden" : "disabled";
    this.subs.textContent = "";
    this.drawCue();
  }
  drawCue() {
    const track = [...this.video.textTracks].find((t) => t.mode === "hidden");
    this.subs.replaceChildren(...[...(track?.activeCues || [])].flatMap((c, i) => [i ? "\n" : "", c.getCueAsHTML()]));
  }

  menu(btn, title, rows, cls = "", note = null) {
    const open = btn.getAttribute("aria-expanded") === "true";
    this.closeMenu();
    if (open) return;
    btn.setAttribute("aria-expanded", "true");
    const el = h("div.menu" + cls, null, h("h4", null, title), rows.map(([name, on, run, seen]) =>
      h("button", { "aria-pressed": String(on), onclick: () => { this.closeMenu(); if (!on) run(); } }, name, (on || seen) && icon("check"))), note);
    box.append(el);
    const r = btn.getBoundingClientRect(), z = r.width / btn.offsetWidth; // offsets ignore the zoom
    el.style.right = Math.max(20, (box.getBoundingClientRect().right - r.right) / z - Math.max(0, (el.offsetWidth - btn.offsetWidth) / 2)) + "px";
    const active = $("[aria-pressed=true]", el);
    if (active) el.scrollTop = active.offsetTop - el.clientHeight / 2;
  }
  closeMenu() { $(".menu", box)?.remove(); $("[aria-expanded=true]", box)?.setAttribute("aria-expanded", "false"); }

  key(e) {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const acts = {
      Space: () => this.toggle(), KeyK: () => this.toggle(), ArrowLeft: () => this.seek(-10), ArrowRight: () => this.seek(10),
      ArrowUp: () => this.nudgeVolume(0.05), ArrowDown: () => this.nudgeVolume(-0.05), KeyF: () => this.full(), F11: () => this.full(),
      KeyM: () => { this.video.muted = !this.video.muted; this.flash(this.video.muted ? "0%" : Math.round(this.video.volume * 100) + "%"); },
      KeyC: () => this.compare(true),
      Comma: () => this.jump(-1), Period: () => this.jump(1), KeyP: () => this.jump(-1), KeyN: () => this.jump(1),
      Escape: () => ($(".menu", box) ? this.closeMenu() : this.isFull ? this.full() : this.close()),
    };
    const run = acts[e.code];
    if (!run) return;
    // Space and Enter still press a button focused from the keyboard.
    if (e.code === "Space" && e.target.matches?.("button:focus-visible")) return;
    e.preventDefault();
    e.stopPropagation();
    run();
  }

  /* drawing */
  awake() {
    box.classList.remove("idle");
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (!this.video.paused && !$(".menu, .upnext", box) && this.drag == null) box.classList.add("idle"); }, 2600);
  }
  tick() {
    const v = this.video, d = v.duration || 0;
    const now = this.drag != null ? this.drag * d : v.currentTime;
    const f = d ? now / d : 0;
    let end = 0;
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 1) end = Math.max(end, v.buffered.end(i));
    $(".pos", this.scrub).style.transform = `scaleX(${f})`;
    $(".buf", this.scrub).style.transform = `scaleX(${d ? end / d : 0})`;
    $(".knob", this.scrub).style.left = f * 100 + "%";
    this.scrub.setAttribute("aria-valuetext", clock(now));
    this.time.textContent = d ? `${clock(now)} / ${clock(d)}` : "";
  }
  drawVolume() {
    const v = this.video, x = v.muted ? 0 : v.volume;
    this.volume.value = x;
    this.volume.style.setProperty("--v", x * 100 + "%");
    this.muteBtn.replaceChildren(icon(x ? "volume" : "mute"));
    clearTimeout(this.volTimer);
    if (!v.muted && v.volume !== state.settings.volume) this.volTimer = setTimeout(() => saveSettings({ volume: v.volume }).catch(() => {}), 500);
  }
  paint() {
    if (this.video.paused || this.video.readyState < 2 || document.hidden) return;
    this.canvas.getContext("2d").drawImage(this.video, 0, 0, 32, 18);
  }

  /** When the sound is longer than the picture, playback stops just short of the end and no "ended" comes. */
  watchEnd() {
    const v = this.video, now = performance.now();
    if (!this.hls || v.paused || v.ended || v.seeking || v.currentTime !== this.lastTime || !(v.duration - v.currentTime < 2)) {
      this.lastTime = v.currentTime;
      this.stoodSince = now;
    } else if (now - this.stoodSince > 900) {
      v.pause();
      this.loading(false);
      this.ended();
    }
  }
  ended() {
    this.save();
    const to = this.neighbour(1);
    if (!to) return this.close();
    const auto = state.settings.auto_next;
    const go = h("button.btn.main" + (auto ? ".count" : ""), { onclick: () => this.open(...to) }, icon("play"), h("span", null, "Включить"));
    if (auto) setTimeout(() => go.isConnected && !this.closed && this.open(...to), 8000); // the button fills up meanwhile
    $(".upnext", box)?.remove();
    this.awake();
    box.append(h("div.upnext", null, h("p", null, "Следующая серия"), h("b", null, epName(...to)),
      h("div.actions", null, go, h("button.btn", { onclick: () => $(".upnext", box).remove() }, "Остаться"))));
  }

  save() {
    const v = this.video;
    if (!this.data || !v.duration || !isFinite(v.duration) || this.pending != null) return;
    const now = Date.now();
    const p = { season: this.season, episode: this.episode, position: Math.round(v.currentTime * 1000), duration: Math.round(v.duration * 1000), updated_at: now };
    const old = findHistory(this.url);
    const entry = { url: this.url, title: this.title, cover: this.cover || old?.cover || "", voice: this.voice.name, season: p.season, episode: p.episode, updated_at: now, episodes: [p] };
    const rest = (old?.episodes || []).filter((x) => x.season !== p.season || x.episode !== p.episode);
    state.history = [{ ...entry, episodes: [...rest, p] }, ...state.history.filter((x) => x !== old)];
    api("history-save", { entry }).catch(() => {});
  }

  close(replace) {
    if (this.closed) return;
    this.closed = true;
    this.save();
    this.run++;
    clearInterval(this.saver); clearInterval(this.painter); clearTimeout(this.idle); clearTimeout(this.volTimer); clearTimeout(this.slowTimer);
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    if (this.isFull) fullscreen(false);
    this.abort.abort();
    this.screen.close();
    this.audio?.close().catch(() => {});
    this.video.pause();
    this.reset();
    session = null;
    document.body.classList.remove("watching");
    if (replace) return;
    for (const el of [box, scrim]) el.classList.add("closing");
    setTimeout(() => { if (!session) for (const el of [box, scrim]) { el.hidden = true; el.replaceChildren(); el.className = ""; } }, 280);
    this.onclose?.();
  }
}
