import { $, h, icon, mark, api, state, media, titleId, sourceOf, findHistory, progressOf, fraction, finished, epName, clock, toast, saveSettings, applyMotion, glow } from "./util.js";
import { openPlayer, playerOpen, warmUp } from "./player.js";

const stage = $("#stage");
const SHELVES = [
  ["Сейчас смотрят", "", "watching"], ["Новые фильмы", "films", "last"], ["Новые серии", "series", "last"],
  ["Популярное", "", "popular"], ["Мультфильмы", "cartoons", "watching"], ["Аниме", "animation", "watching"],
];
const YEAR = new Date().getFullYear();
// What each site offers. AnimeGO has no filters: every tab there is a page of the site.
const SOURCES = {
  "": { name: "HDRezka", shelves: SHELVES },
  animego: { name: "AnimeGO", shelves: [["Сейчас выходят", "status/ongoing"], ["Лучшее за всё время", "top-250"], [`Новинки ${YEAR}`, `season/${YEAR}`], ["Романтика", "genre/romance"], ["Фэнтези", "genre/fantasy"]],
    sections: [["Сейчас выходят", "status/ongoing"], ["ТОП-250", "top-250"], [String(YEAR), `season/${YEAR}`], [String(YEAR - 1), `season/${YEAR - 1}`], ["Экшен", "genre/action"], ["Романтика", "genre/romance"], ["Комедия", "genre/comedy"], ["Драма", "genre/drama"], ["Фэнтези", "genre/fantasy"], ["Фантастика", "genre/sci-fi"], ["Детектив", "genre/mystery"], ["Ужасы", "genre/horror"]] },
};
let away = false; // HDRezka does not answer, AnimeGO stands in for it; not saved, the next start tries HDRezka again
let starting = true; // the only time the app may change the site by itself: the first load of the home page
// HDRezka shows its lists in a few seconds; when it is blocked, trying every mirror takes much longer.
// Where it has worked before, it is worth waiting for: a poor connection gets there in the end.
const patience = () => (state.settings.last_mirror ? 20000 : 8000);
const source = () => (away ? "animego" : SOURCES[state.settings.source] ? state.settings.source : "");
const GENRES = [["Всё", ""], ["Фильмы", "films"], ["Сериалы", "series"], ["Мультфильмы", "cartoons"], ["Аниме", "animation"]];
const FILTERS = [["Сейчас смотрят", "watching"], ["Новинки", "last"], ["Популярное", "popular"]];

/* ---------- building blocks ---------- */

const known = new Set(); // covers that have loaded: shown at once, without fading in again
function poster(item, extra, later) {
  const el = h("div.poster", null, h("span.letter", null, (item.title || "?")[0]));
  setCover(el, item.cover, later);
  if (extra) el.append(extra);
  return el;
}
function setCover(el, cover, later) {
  if (!cover) return;
  const seen = known.has(cover);
  const img = h(seen ? "img.on.known" : "img", { crossorigin: "anonymous", alt: "", decoding: seen ? "sync" : "async", fetchpriority: later && "low" });
  const old = $("img", el);
  img.addEventListener("load", () => { known.add(cover); img.decoding = "sync"; img.classList.add("on"); setTimeout(() => old?.remove(), 500); });
  img.addEventListener("error", () => img.remove());
  img.src = media(cover);
  $(".letter", el).after(...(old ? [old, img] : [img]));
}

function card(item, i) {
  const el = h("button.card.rise", { style: { "--i": Math.min(i, 14) }, "data-id": titleId(item.url), onclick: () => openTitle(item, $(".poster", el)) },
    poster(item, item.info && h("span.tag", null, item.info.replace(/сезон(?=\d)/, "сезон, ").replace(/(\S)\(/, "$1 (")), i > 9),
    h("div.name", null, item.title), h("div.sub", null, item.subtitle));
  return el;
}

function resumeCard(entry, i) {
  const p = progressOf(entry, entry.season, entry.episode);
  const cover = poster(entry);
  const el = h("button.resume.rise", { style: { "--i": Math.min(i, 14) }, "data-id": titleId(entry.url), onclick: () => openTitle(entry, cover, true) },
    cover, h("span.play", null, icon("play")),
    h("div.body", null,
      h("div.name", null, entry.title),
      h("div.sub", null, [entry.season ? `S${entry.season} E${entry.episode}` : "", entry.voice].filter(Boolean).join(" · ")),
      h("div", { style: { flex: 1 } }),
      h("div.when", null, h("span.sub", null, p?.duration ? `${clock(p.position / 1000)} из ${clock(p.duration / 1000)}` : clock((p?.position || 0) / 1000)),
        h("span.from" + (sourceOf(entry.url) ? ".anime" : ""), null, SOURCES[sourceOf(entry.url)].name)),
      p?.duration ? h("div.meter", null, h("i", { style: { width: fraction(p) * 100 + "%" } })) : null));
  if (!entry.cover) coverLater(entry, cover);
  return el;
}
// Titles from rezka-cli come without covers: ask for them one at a time.
let coverQueue = Promise.resolve();
const coverAsked = new Map();
function coverLater(entry, el) {
  const id = titleId(entry.url);
  if (!coverAsked.has(id)) {
    coverQueue = coverQueue.then(() => api("cover", { url: entry.url })).then((d) => d.cover, () => "");
    coverAsked.set(id, coverQueue);
  }
  coverAsked.get(id).then((cover) => {
    if (cover) { entry.cover = cover; setCover(el, cover); } else coverAsked.delete(id);
  });
}

function tabs(options, value, pick) {
  const thumb = h("span.thumb");
  const box = h("div.tabs", null, thumb);
  const place = () => {
    const on = $("[aria-pressed=true]", box);
    if (!on || !on.offsetWidth) return;
    thumb.style.width = on.offsetWidth + "px";
    thumb.style.transform = `translateX(${on.offsetLeft}px)`;
  };
  for (const [name, v] of options) {
    box.append(h("button", { "aria-pressed": String(v === value), onclick: (e) => {
      $("[aria-pressed=true]", box)?.setAttribute("aria-pressed", "false");
      e.currentTarget.setAttribute("aria-pressed", "true");
      e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
      place(); pick(v);
    } }, name));
  }
  new ResizeObserver(place).observe(box);
  return box;
}

const empty = (ico, title, text, ...actions) => h("div.empty.rise", null, icon(ico), h("h2", null, title), h("p", null, text), h("div.actions", null, actions));
const skeletonCards = (n) => Array.from({ length: n }, () => h("div.card", null, h("div.poster.skel"), h("div.skel", { style: { height: "14px", "margin-top": "14px", width: "75%" } })));

/** Chooses the site for the home page and the catalog. Search and history cover both. */
function sourceSwitch() {
  return h("div.source", { role: "group", "aria-label": "Сайт" }, tabs(Object.entries(SOURCES).map(([v, s]) => [s.name, v]), source(), pickSource));
}
async function pickSource(v) {
  if (v === source()) return;
  try { await saveSettings({ source: v }); } catch (e) { return toast(e.message); }
  away = starting = false;
  delete kept.home; delete kept.catalog;
  stack.length = 0;
  const name = current?.name === "catalog" ? "catalog" : "home";
  show((kept[name] = { name, ...makers[name]() }));
}

/**
 * Opens AnimeGO when HDRezka does not answer at startup. Never later and never over another page or the player:
 * nobody should be moved away from what they are doing. False: stay and show the error.
 */
async function standIn(home, needed = () => true) {
  const can = () => starting && !source() && needed() && current?.el === home && !playerOpen();
  if (!can()) return false;
  try { await api("browse", { source: "animego", genre: SOURCES.animego.shelves[0][1], limit: 20 }); } catch { return false; }
  if (!can()) return false;
  away = true; starting = false;
  delete kept.catalog;
  show((kept.home = { name: "home", ...makers.home() }));
  toast("HDRezka недоступна, открыт AnimeGO", "Вернуться", () => pickSource(""));
  return true;
}

/* ---------- navigation ---------- */

const NAV = [["home", "Главная"], ["catalog", "Каталог", "grid"], ["search", "Поиск"], ["history", "История"], null, ["settings", "Настройки"]];
const makers = { home, catalog, search, history, settings };
const kept = {}; // pages that keep their state and scroll position
let current = null; // {name, el, scroll, leave, item}
const stack = [];

function buildRail() {
  const rail = $("#rail");
  rail.append(mark("logo"), h("span.pill"));
  for (const n of NAV) {
    rail.append(n ? h("button", { "data-nav": n[0], onclick: () => go(n[0]) }, icon(n[2] || n[0]), n[1]) : h("span.gap"));
  }
}
function markRail(name) {
  const pill = $("#rail .pill");
  $("#rail [aria-current]")?.removeAttribute("aria-current");
  const btn = $(`#rail [data-nav="${name}"]`);
  if (!btn) return;
  btn.setAttribute("aria-current", "page");
  pill.style.transform = `translateY(${btn.offsetTop}px)`;
}

/** Leaves a page ready to come back as it was: no entrance again, every row where it stood. */
function settle(page) {
  page.scroll = page.el.scrollTop;
  page.rows = [...page.el.querySelectorAll(".row")].filter((r) => r.scrollLeft).map((r) => [r, r.scrollLeft]);
  for (const el of page.el.querySelectorAll(".leave")) el.remove();
  for (const el of page.el.querySelectorAll(".rise")) el.classList.remove("rise");
  for (const el of page.el.querySelectorAll(".hero .slide, .resume, .title-top, .ep")) el.classList.add("still");
}

/** Shows a page. `from` is the cover that flies into the new page's cover. */
function show(page, from) {
  const swap = () => {
    if (current) { settle(current); current.leave?.(); current.el.remove(); }
    current = page;
    stage.append(page.el);
    page.el.scrollTop = page.scroll || 0;
    page.rows?.forEach(([row, left]) => row.scrollTo({ left, behavior: "instant" }));
    page.enter?.();
    markRail(page.name === "title" ? stack[0]?.name || "home" : page.name);
  };
  const calm = document.documentElement.classList.contains("calm");
  if (!document.startViewTransition || calm || !current) return swap();
  if (from) from.style.viewTransitionName = "cover";
  let to;
  const t = document.startViewTransition(() => {
    const leavingTitle = current.name === "title" ? current : null;
    if (from) from.style.viewTransitionName = "";
    swap();
    if (from) to = $(".side .poster", page.el);
    else if (leavingTitle) {
      const id = CSS.escape(titleId(leavingTitle.item.url));
      to = [...page.el.querySelectorAll(`[data-id="${id}"] .poster`)].find((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      });
      if (!to) $(".side .poster", leavingTitle.el)?.style.setProperty("view-transition-name", "");
    }
    if (to) to.style.viewTransitionName = "cover";
  });
  t.ready.catch(() => {});
  t.finished.finally(() => { if (to) to.style.viewTransitionName = ""; });
}

function go(name) {
  if (current?.name === name) {
    if (name === "search") $("input", current.el)?.focus();
    else current.el.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  stack.length = 0;
  const keep = name === "home" || name === "catalog" || name === "search";
  show((keep && kept[name]) || (kept[name] = { name, ...makers[name]() }));
}
function back() {
  const page = stack.pop();
  if (!page) return current?.name !== "home" && go("home");
  if (page.name === "history") Object.assign(page, makers.history()); // progress may have changed
  const cover = $(".side .poster", current.el);
  if (cover) cover.style.viewTransitionName = "cover";
  show(page);
}
function openTitle(item, from, resume) {
  const page = { name: "title", item, ...titlePage(item, resume) };
  stack.push(current);
  show(page, from);
}

/* ---------- home ---------- */

function home() {
  const el = h("section.view");
  const hero = h("div");
  const resume = h("div");
  const shelves = h("div");
  const from = source(), rows = SOURCES[from].shelves;
  el.append(sourceSwitch(), hero, resume, shelves);
  let spot;

  let drawn;
  const drawResume = () => {
    const list = state.history.slice(0, 12);
    const now = JSON.stringify(list);
    if (now === drawn) return;
    const again = drawn != null;
    drawn = now;
    resume.replaceChildren(...(list.length ? [shelf("Продолжить просмотр", list.map(resumeCard), () => go("history"))] : []));
    if (again) for (const c of resume.querySelectorAll(".resume")) { c.classList.remove("rise"); c.classList.add("still"); }
  };
  const load = async () => {
    hero.replaceChildren(h("div.hero", null, h("div.slide", null, h("div.text", { style: { width: "50%" } },
      h("div.skel", { style: { height: "58px", width: "85%" } }), h("div.skel", { style: { height: "18px", width: "50%", "margin-top": "22px" } }), h("div.skel", { style: { height: "50px", width: "170px", "margin-top": "28px" } })))));
    shelves.replaceChildren(...rows.map(([name]) => shelf(name, skeletonCards(9))));
    // Rejects when the row has nothing to show, after saying so in its place.
    const fill = async ([name, genre, filter], i, slot) => {
      try {
        const items = await api("browse", { source: from, genre, filter, limit: from ? 20 : 36 });
        if (!items.length) throw new Error("Сайт прислал пустой список.");
        if (i === 0) { spot = spotlight(items.filter((x) => x.cover).slice(0, 6)); hero.replaceChildren(spot.el); if (current?.el === el) spot.start(); }
        slot.replaceWith(shelf(name, items.map(card), () => openCatalog(genre, filter)));
      } catch (e) {
        if (i === 0) hero.replaceChildren(h("div", { style: { height: "20px" } }));
        $(".row", slot)?.replaceWith(h("div.fail", null, e.message, h("button.chip", { onclick: () => { $(".fail", slot).replaceWith(h("div.row", null, skeletonCards(9))); fill(rows[i], i, slot).catch(() => {}); } }, "Повторить")));
        throw e;
      }
    };
    // The site works when there is something to watch: a blocked one may answer and still show nothing.
    let up = false;
    const ready = (from ? Promise.resolve() : api("connect"))
      .then(() => Promise.any(rows.map((row, i) => fill(row, i, shelves.children[i])))).then(() => { up = true; });
    try {
      if (starting && !from) {
        const slow = await Promise.race([ready, new Promise((ok) => setTimeout(ok, patience(), "slow"))]);
        if (slow && await standIn(el, () => !up)) {
          ready.then(() => away && !playerOpen() && toast("HDRezka снова доступна", "Открыть", () => pickSource("")), () => {});
          return;
        }
      }
      await ready;
      starting = false;
    } catch (e) {
      if (await standIn(el)) return;
      starting = false;
      hero.replaceChildren(empty("cloud", "Не удалось подключиться", (e.errors?.[0] || e).message,
        h("button.btn.main", { onclick: load }, "Повторить"), !from && h("button.btn", { onclick: () => go("settings") }, "Указать зеркало"),
        h("button.btn", { onclick: () => pickSource(from ? "" : "animego") }, from ? "Открыть HDRezka" : "Открыть AnimeGO")));
      shelves.replaceChildren();
    }
  };
  load();
  return { el, enter: () => { drawResume(); spot?.start(); }, leave: () => spot?.stop(), reload: load };
}

function shelf(name, kids, more) {
  const row = h("div.row", null, kids);
  const by = (d) => row.scrollBy({ left: d * row.clientWidth * 0.8 });
  const prev = h("button.round", { "aria-label": "Назад", onclick: () => by(-1), disabled: true }, icon("left"));
  const next = h("button.round", { "aria-label": "Вперёд", onclick: () => by(1) }, icon("right"));
  const update = () => { prev.disabled = row.scrollLeft < 8; next.disabled = row.scrollLeft + row.clientWidth > row.scrollWidth - 8; };
  row.addEventListener("scroll", update, { passive: true });
  new ResizeObserver(update).observe(row);
  return h("section.shelf", null, h("div.shelf-head", null, h("h2", null, name), more && h("button.more", { onclick: more }, "Показать всё"), prev, next), row);
}

function spotlight(items) {
  const el = h("div.hero");
  const dots = h("div.dots", null, items.map((x, i) => h("button", { "aria-label": x.title, onclick: () => pick(i) }, h("i"))));
  el.append(dots);
  let at = -1;
  // The progress bar is the timer: it pauses while the pointer is over the hero.
  dots.addEventListener("animationend", () => pick((at + 1) % items.length));
  const step = (i) => [...dots.children].forEach((d, n) => { d.className = n < i ? "done" : n === i ? "now" : ""; });
  function pick(i) {
    if (!items.length) return;
    at = i;
    const item = items[i];
    for (const old of el.querySelectorAll(".back, .slide")) {
      old.classList.add("leave");
      setTimeout(() => old.remove(), 500);
    }
    const about = h("p.about", { style: { "--i": 2 } });
    const cover = poster({ ...item, cover: item.big || item.cover });
    const open = () => openTitle(item, cover);
    const img = $("img", cover);
    img?.addEventListener("load", () => current?.name === "home" && at === i && glow(img));
    el.prepend(h("div.back", { style: { "background-image": `url("${media(item.cover)}")` } }),
      h("div.slide", { "data-id": titleId(item.url) },
        h("div.text", null, h("h1", null, item.title), h("p.meta", { style: { "--i": 1 } }, [item.subtitle, item.info].filter(Boolean).join(" · ")), about,
          h("button.btn.main", { style: { "--i": 3 }, onclick: open }, icon("play"), "Смотреть")),
        h("div.cover.card", { onclick: open }, cover)));
    step(i);
    if (item.about != null) about.textContent = item.about;
    else setTimeout(() => at === i && el.isConnected && api("details", { url: item.url, brief: true }).then((d) => {
      about.textContent = item.about = d.description || "";
      if (d.cover) setCover(cover, (item.big = d.cover)); // lists carry a small cover, too soft for this size
    }, () => {}), 700);
  }
  return { el, start: () => (at < 0 ? pick(0) : step(at)), stop: () => [...dots.children].forEach((d) => (d.className = "")) };
}

/* ---------- catalog ---------- */

function openCatalog(genre, filter) {
  kept.catalog = { name: "catalog", ...catalog(genre, filter) };
  stack.length = 0;
  show(kept.catalog);
}
function catalog(genre, filter = "watching") {
  const from = source();
  genre ??= from ? SOURCES[from].sections[0][1] : "";
  const grid = h("div.grid");
  const tail = h("div", { style: { height: "80px" } });
  const el = h("section.view", null, h("div.wrap", null, h("div.page-head", null, h("h1.page-title", null, "Каталог"), sourceSwitch()),
    h("div.chips", { style: { "margin-bottom": "14px" } }, from ? tabs(SOURCES[from].sections, genre, (v) => { genre = v; reset(); }) : [tabs(GENRES, genre, (v) => { genre = v; reset(); }), tabs(FILTERS, filter, (v) => { filter = v; reset(); })]), grid, tail));
  let run = 0, limit = 0, busy = false, end = false;
  const MAX = 180;
  async function more() {
    if (busy || end) return;
    busy = true;
    const mine = run;
    const want = Math.min(limit + 36, MAX);
    const skel = skeletonCards(limit ? 6 : 14);
    grid.append(...skel);
    try {
      const items = await api("browse", { source: from, genre, filter, limit: want });
      if (mine !== run) return;
      grid.append(...items.slice(limit).map((x, i) => card(x, i % 36)));
      end = items.length < want || want === MAX;
      limit = want;
      if (!items.length) grid.append(h("p", null, "Здесь пока пусто"));
    } catch (e) {
      if (mine !== run) return;
      end = true;
      tail.replaceChildren(h("div.shelf", null, h("div.fail", null, e.message, h("button.chip", { onclick: () => { tail.replaceChildren(); end = false; more(); } }, "Повторить"))));
    } finally {
      skel.forEach((s) => s.remove());
      if (mine === run) busy = false;
    }
  }
  function reset() { run++; limit = 0; busy = end = false; grid.replaceChildren(); tail.replaceChildren(); el.scrollTop = 0; more(); }
  new IntersectionObserver((e) => e.at(-1).isIntersecting && more(), { root: el, rootMargin: "500px" }).observe(tail);
  return { el };
}

/* ---------- search ---------- */

function search() {
  const input = h("input", { placeholder: "Фильм, сериал, аниме…", spellcheck: "false", "aria-label": "Поиск" });
  const clear = h("button.round", { "aria-label": "Очистить", hidden: true, onclick: () => { input.value = ""; changed(); input.focus(); } }, icon("close"));
  const out = h("div");
  const wrap = h("div.wrap", null, h("div.searchbox", null, icon("search"), input, clear), out);
  const hint = () => out.replaceChildren(empty("search", "Что посмотрим?", "Начните вводить название. Ищем сразу на HDRezka и AnimeGO."));
  let timer, run = 0;
  const find = async () => {
    const q = input.value.trim(), mine = ++run;
    if (q.length < 2) { wrap.classList.remove("busy"); return hint(); }
    wrap.classList.add("busy");
    // Each site answers in its own time and shows up as it does; the chosen one stands first.
    const order = Object.keys(SOURCES).sort((a, b) => (b === source()) - (a === source()));
    const boxes = order.map(() => h("div"));
    let found = 0;
    const failed = [];
    out.replaceChildren(...boxes);
    await Promise.all(order.map(async (from, i) => {
      try {
        const items = await api("search", { source: from, query: q, limit: 36 });
        if (mine !== run || !items.length) return;
        found += items.length;
        boxes[i].replaceChildren(h("h2.found", null, SOURCES[from].name, h("small", null, String(items.length))), h("div.grid", null, items.map(card)));
      } catch (e) { failed.push([SOURCES[from].name, e.message, i]); }
    }));
    if (mine !== run) return;
    wrap.classList.remove("busy");
    if (found) failed.forEach(([name, text, i]) => boxes[i].replaceChildren(h("h2.found", null, name), h("p.missed", null, text)));
    else if (failed.length) out.replaceChildren(empty("cloud", "Поиск не удался", failed.map(([name, text]) => `${name}: ${text}`).join(" "), h("button.btn", { onclick: find }, "Повторить")));
    else out.replaceChildren(empty("search", "Ничего не нашлось", "Проверьте название или попробуйте оригинальное."));
  };
  const changed = () => { clear.hidden = !input.value; clearTimeout(timer); timer = setTimeout(find, 350); };
  input.addEventListener("input", changed);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { clearTimeout(timer); find(); } });
  hint();
  return { el: h("section.view", null, wrap), enter: () => input.focus({ preventScroll: true }) };
}

/* ---------- title ---------- */

function titlePage(item, resume) {
  const cover = poster(item);
  const facts = h("div.facts"), orig = h("p.orig"), actions = h("div.actions"), about = h("p.about"), credits = h("dl.credits"), voicesBox = h("div.block"), seasonsBox = h("div.block");
  const light1 = h("div.back"), more = h("div");
  const el = h("section.view.title-view", null,
    h("div.title-top", null, light1, h("button.round.back-btn", { "aria-label": "Назад", onclick: back }, icon("back")),
      h("div.title-page", null, h("div.side.card", null, cover), h("div.title-main", null, h("h1", null, item.title), orig, facts, actions, credits, about, voicesBox, seasonsBox))),
    more);
  const backdrop = (url) => { if (url) light1.style.backgroundImage = `url("${media(url)}")`; };
  backdrop(item.cover);
  const bone = (w, ht) => h("div.skel", { style: { width: w, height: ht + "px" } });
  let d, voice, seasons, season, run = 0;
  // The page may open from a card that knows the mirror's small cover; keep the glow in step.
  const light = () => { const i = $("img", cover); if (i) i.complete ? glow(i) : i.addEventListener("load", () => el.isConnected && glow(i)); };

  async function load() {
    facts.replaceChildren(bone("260px", 20));
    actions.replaceChildren(bone("190px", 50));
    about.replaceChildren(bone("100%", 14), h("br"), bone("92%", 14), h("br"), bone("64%", 14));
    voicesBox.replaceChildren(); seasonsBox.replaceChildren();
    try {
      d = await api("details", { url: item.url });
    } catch (e) {
      facts.replaceChildren(); about.replaceChildren();
      actions.replaceChildren(h("p", null, e.message), h("button.btn", { onclick: load }, "Повторить"));
      return;
    }
    orig.textContent = d.original_title;
    facts.replaceChildren(...[
      d.site && h("span.site", null, d.site), d.rating && h("span.score", null, h("b", null, d.rating.toFixed(1)), "на сайте"),
      d.imdb && h("span.score", null, h("b", null, d.imdb.toFixed(1)), "IMDb"), d.kinopoisk && h("span.score", null, h("b", null, d.kinopoisk.toFixed(1)), "Кинопоиск"),
      ...[d.year, d.countries.join(", "), d.duration, d.age, d.genres.slice(0, 4).join(", ")].filter(Boolean).map((t) => h("span", null, t))].filter(Boolean));
    about.textContent = d.description;
    if (d.cover && d.cover !== item.cover) setCover(cover, d.cover);
    if (!item.cover) backdrop(d.cover);
    credits.replaceChildren(...[["Режиссёр", d.directors.slice(0, 3)], ["В ролях", d.cast.slice(0, 7)], ["Премьера", [d.released]], ["Слоган", [d.tagline]]]
      .filter(([, v]) => v.some(Boolean)).map(([k, v]) => h("div", null, h("dt", null, k), h("dd", null, v.join(", ")))));
    loadRelated();
    const saved = findHistory(item.url);
    const free = d.voices.filter((v) => !v.premium);
    voice = free.find((v) => v.name === saved?.voice) || free.find((v) => v.default) || free[0];
    if (!voice) {
      actions.replaceChildren(h("p", null, d.voices.length ? "Все озвучки доступны только с Premium на сайте." : d.note || "Сайт пока не даёт смотреть этот тайтл."));
      return;
    }
    d.voices = free; // the others play only a teaser without Premium
    drawVoices(false);
    pickVoice();
  }

  // Extra: the page is complete without it, so a failure stays silent.
  async function loadRelated() {
    if (more.childElementCount) return;
    const r = await api("related", { url: item.url }).catch(() => null);
    if (!r) return;
    const parts = r.parts.filter((x) => titleId(x.url) !== titleId(item.url));
    if (parts.length) more.append(h("section.shelf", null, h("div.shelf-head", null, h("h2", null, "Другие части")),
      h("div.parts", null, parts.slice(0, 12).map((x) => h("button.part", { onclick: () => openTitle(x) }, h("span", null, x.title), h("small", null, x.subtitle))))));
    if (r.similar.length) more.append(shelf("Похожее", r.similar.map(card)));
  }

  function drawVoices(all) {
    if (d.voices.length < 2) return voicesBox.replaceChildren();
    const list = all || d.voices.length <= 12 ? d.voices : d.voices.slice(0, 10);
    if (!list.includes(voice)) list.push(voice);
    voicesBox.replaceChildren(h("h3", null, "Озвучка"), h("div.chips", null,
      list.map((v) => h("button.chip", { "aria-pressed": String(v === voice), onclick: () => { voice = v; drawVoices(all); pickVoice(); } }, v.name)),
      list.length < d.voices.length && h("button.chip", { onclick: () => drawVoices(true) }, `Ещё ${d.voices.length - list.length}`)));
  }

  async function pickVoice() {
    const mine = ++run;
    actions.replaceChildren(h("button.btn.main", { disabled: true }, "Загружаю…"));
    try {
      const got = await api("episodes", { url: item.url, voice: voice.index });
      if (mine !== run) return;
      seasons = got;
    } catch (e) {
      if (mine !== run) return;
      seasonsBox.replaceChildren();
      actions.replaceChildren(h("p", null, e.message), h("button.btn", { onclick: pickVoice }, "Повторить"));
      return;
    }
    draw(true);
    if (resume) { resume = false; if (el.isConnected) play(...target()); }
  }

  /** The unfinished episode, or the one after a finished one. */
  function target() {
    const saved = findHistory(item.url);
    const order = seasons.flatMap((s) => s.episodes.map((e) => [s.number, e]));
    if (!order.length) return [0, 0];
    const i = order.findIndex(([s, e]) => s === saved?.season && e === saved?.episode);
    if (i < 0) return order[0];
    return finished(progressOf(saved, ...order[i])) ? order[i + 1] || order[i] : order[i];
  }

  function draw(first) {
    if (!seasons) return;
    const saved = findHistory(item.url);
    const [s, e] = target();
    const p = progressOf(saved, s, e);
    const going = p && p.position > 5000 && !finished(p);
    const mine = voice;
    setTimeout(() => el.isConnected && voice === mine && warmUp(item.url, mine.index, s, e), 500);
    actions.replaceChildren(h("button.btn.main", { onclick: () => play(s, e) }, icon("play"), going || saved ? "Продолжить" : "Смотреть",
      h("small", null, [s ? `S${s} E${e}` : "", going ? clock(p.position / 1000) : ""].filter(Boolean).join(" · "))));
    if (going) actions.append(h("button.btn", { onclick: () => play(s, e, true) }, "С начала"));
    if (!seasons.length) return seasonsBox.replaceChildren();
    if (first || !seasons.some((x) => x.number === season)) season = s;
    const grid = h("div.episodes");
    const fill = () => grid.replaceChildren(...seasons.find((x) => x.number === season).episodes.map((n, i) => {
      const q = progressOf(saved, season, n), done = finished(q);
      const last = saved && saved.season === season && saved.episode === n;
      return h("button.ep.rise" + (done ? ".seen" : "") + (last ? ".last" : ""), { style: { "--i": Math.min(i, 24) * 0.5 }, "aria-label": epName(season, n), onclick: () => play(season, n) },
        String(n), done && icon("check"), !done && fraction(q) > 0.01 && h("div.meter", null, h("i", { style: { width: fraction(q) * 100 + "%" } })));
    }));
    fill();
    seasonsBox.replaceChildren(h("h3", null, seasons.length > 1 ? "Сезоны и серии" : "Серии"),
      seasons.length > 1 ? tabs(seasons.map((x) => [`${x.number} сезон`, x.number]), season, (v) => { season = v; fill(); }) : "", grid);
  }

  function play(s, e, restart) {
    openPlayer({ url: item.url, title: d.title || item.title, cover: item.cover || d.cover, voice, seasons, season: s, episode: e, restart, onclose: () => draw(true) });
  }
  load();
  return { el, enter: light };
}

/* ---------- history ---------- */

function history() {
  const list = h("div.hist");
  const el = h("section.view", null, h("div.wrap", null, h("h1.page-title", null, "История"), list));
  const none = () => list.replaceWith(empty("history", "История пуста", "Здесь появится всё, что вы начнёте смотреть. Просмотренное в rezka-cli добавится само."));
  state.history.forEach((entry, i) => {
    const cell = h("div.cell", null, resumeCard(entry, i), h("button.round.del", { "aria-label": "Удалить из истории", onclick: async () => {
      await api("history-remove", { url: entry.url });
      state.history = state.history.filter((x) => x !== entry);
      cell.classList.add("gone");
      setTimeout(() => { cell.remove(); if (!state.history.length && el.isConnected) none(); }, 320);
      toast("Удалено из истории", "Вернуть", async () => {
        await api("history-save", { entry });
        state.history = await api("history");
        if (current?.name === "history") { current = null; el.remove(); show({ name: "history", ...history() }); }
      });
    } }, icon("close")));
    list.append(cell);
  });
  if (!state.history.length) none();
  return { el };
}

/* ---------- settings ---------- */

function settings() {
  const s = state.settings;
  const input = h("input", { value: s.mirror, placeholder: "Автоматически", spellcheck: "false", "aria-label": "Адрес зеркала" });
  const save = async (change) => { try { await saveSettings(change); return true; } catch (e) { toast(e.message); return false; } };
  const mirror = async (e) => {
    const btn = e.currentTarget;
    if (!(await save({ mirror: input.value }))) return;
    input.value = state.settings.mirror;
    btn.disabled = true; btn.textContent = "Проверяю…";
    try {
      const { base } = await api("connect");
      toast("Подключено: " + new URL(base).host);
      away = false;
      delete kept.home; delete kept.catalog;
    } catch (err) { toast(err.message); }
    btn.disabled = false; btn.textContent = "Проверить";
  };
  const toggle = (key, title, text) => h("div.item", null, h("div", null, h("b", null, title), h("p", null, text)),
    h("button.switch", { role: "switch", "aria-label": title, "aria-checked": String(s[key]), onclick: (e) => {
      const on = e.currentTarget.getAttribute("aria-checked") !== "true";
      e.currentTarget.setAttribute("aria-checked", String(on));
      save({ [key]: on });
    } }));
  const key = (k, t) => h("span", null, h("kbd", null, k), " " + t);
  let sure = false;
  const el = h("section.view", null, h("div.wrap", null, h("h1.page-title", null, "Настройки"), h("div.set", null,
    h("div.item.tall", null, h("b", null, "Зеркало сайта"), h("p", null, "Оставьте пустым, и приложение само найдёт рабочее."), h("div.field", null, input, h("button.btn", { onclick: mirror }, "Проверить"))),
    toggle("direct", "Работать без VPN", "Если провайдер не пускает на сайт, приложение попробует пройти само. Помогает не у всех провайдеров, тогда нужен VPN."),
    h("div.item.tall", null, h("b", null, "Качество"), h("p", { style: { "margin-bottom": "12px" } }, "«Авто» быстро стартует и подстраивается под сеть. Остальные не меняются сами; если такого нет, включится ближайшее ниже."),
      tabs(["360p", "480p", "720p", "1080p", "1080p Ultra", "2K", "4K"].map((q) => [q, q]).toSpliced(0, 0, ["Авто", "auto"]), s.quality, (v) => save({ quality: v }))),
    toggle("auto_next", "Следующая серия сама", "После конца серии через 8 секунд включится следующая."),
    toggle("motion", "Анимации", "Выключите, если интерфейс подтормаживает или движение мешает."),
    h("div.item", null, h("div", null, h("b", null, "История просмотра"), h("p", null, `Тайтлов: ${state.history.length}. История rezka-cli при этом не изменится.`)),
      h("button.btn", { disabled: !state.history.length, onclick: async (e) => {
        const btn = e.currentTarget;
        if (!sure) { sure = true; btn.textContent = "Точно очистить?"; return; }
        await api("history-clear"); state.history = []; btn.disabled = true; btn.textContent = "Очищено";
      } }, "Очистить")),
    h("div.item.tall", null, h("b", null, "Клавиши"), h("div.keys", null, key("Ctrl K", "поиск"), key("Esc", "назад"), key("Пробел", "пауза"), key("← →", "10 секунд"), key("↑ ↓", "громкость"), key("F", "весь экран"), key("M", "без звука"), key("< >", "серии"), key("C", "оригинал вместо улучшенной картинки"))),
    h("p", { style: { color: "var(--dim)", padding: "8px 24px" } }, `Rezka ${state.version}. Неофициальный клиент, видео не хранит.`))));
  return { el };
}

/* ---------- pointer, keys, window ---------- */

let tilted;
const untilt = () => { if (tilted) { tilted.classList.remove("tilting"); for (const p of ["--rx", "--ry"]) $(".poster", tilted)?.style.removeProperty(p); tilted = null; } };
stage.addEventListener("pointermove", (e) => {
  const el = e.target.closest?.(".card");
  if (el !== tilted) {
    untilt();
    if (el) { tilted = el; if (!el.closest(".title-page, .hero")) glow($("img", el), 220); setTimeout(() => tilted === el && el.classList.add("tilting"), 120); }
  }
  if (!el || document.documentElement.classList.contains("calm")) return;
  const p = $(".poster", el), r = el.getBoundingClientRect(), ph = (r.width / el.offsetWidth) * p.offsetHeight; // offsets ignore the zoom
  const x = (e.clientX - r.left) / r.width, y = Math.min(1, (e.clientY - r.top) / ph);
  p.style.setProperty("--ry", (x - 0.5) * 16 + "deg");
  p.style.setProperty("--rx", (0.5 - y) * 12 + "deg");
  p.style.setProperty("--gx", x * 100 + "%");
  p.style.setProperty("--gy", y * 100 + "%");
}, { passive: true });
stage.addEventListener("pointerleave", untilt);
stage.addEventListener("pointerover", (e) => { const r = e.target.closest?.(".resume"); if (r) glow($("img", r), 220); });

addEventListener("keydown", (e) => {
  if (playerOpen()) return;
  const typing = e.target.matches?.("input");
  if ((e.ctrlKey && e.code === "KeyK") || (!typing && e.code === "Slash")) { e.preventDefault(); go("search"); }
  else if (e.key === "Escape" || (e.altKey && e.key === "ArrowLeft")) { e.preventDefault(); if (typing && e.key === "Escape" && e.target.value) { e.target.value = ""; e.target.dispatchEvent(new Event("input")); } else back(); }
  else if (e.code === "F5" || (e.ctrlKey && e.code === "KeyR")) { e.preventDefault(); if (current?.name === "home") current.reload(); }
});
addEventListener("mouseup", (e) => { if (e.button === 3 && !playerOpen()) { e.preventDefault(); back(); } });
addEventListener("contextmenu", (e) => { if (!e.target.matches?.("input")) e.preventDefault(); });

function buildWindow() {
  const w = window.runtime;
  if (!w?.WindowMinimise) return; // plain browser
  const pic = (d) => { const t = document.createElement("template"); t.innerHTML = `<svg viewBox="0 0 11 11"><path d="${d}"/></svg>`; return t.content.firstChild; };
  $("#wincontrols").append(
    h("button", { "aria-label": "Свернуть", onclick: () => w.WindowMinimise() }, pic("M.5 5.5h10")),
    h("button", { "aria-label": "Развернуть", onclick: () => w.WindowToggleMaximise() }, pic("M1 1h9v9H1z")),
    h("button", { "aria-label": "Закрыть", onclick: () => w.Quit() }, pic("m1 1 9 9M10 1l-9 9")));
  $("#bar").addEventListener("dblclick", (e) => e.target.id === "bar" && w.WindowToggleMaximise());
}

/** On big windows everything grows, so the page fills the screen instead of a corner of it. */
function fit() {
  const z = Math.min(1.35, Math.max(1, Math.min(innerWidth / 1500, innerHeight / 850)));
  document.documentElement.style.setProperty("--z", Math.round(z * 20) / 20);
}
addEventListener("resize", fit);
fit();

setTimeout(() => $("#splash").remove(), 1700);
buildWindow();
buildRail();
async function start() {
  Object.assign(state, await api("boot"));
  applyMotion();
  go("home");
}
// The window appears only after the page has loaded, and covers asked for before that count as a part of
// the page: with a slow site the app would run for a long time without any window.
if (document.readyState === "complete") start();
else addEventListener("load", start, { once: true });
