// Cider 4 Inline Credits Plugin
// Displays Mixing, Mastering, Producer, Recording, Writer, and Arranger credits inline
// in track rows (with zero title overlap) and a compact hoverable badge in the bottom player bar.

const PLUGIN_ID = "dev.miruemu.inline-credits";
const STORAGE_CFG_KEY = "cider-inline-credits:cfg:v2";
const STORAGE_CACHE_KEY = "cider-inline-credits:cache:v2";
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for populated credits
const EMPTY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours for empty credits (new releases)
const CACHE_MAX_ENTRIES = 1500;
const BATCH_SIZE = 15;
const BATCH_DEBOUNCE_MS = 140;

const STR = {
  title: "Inline Credits",
  presetEngineer: "Sound Engineer",
  presetSongwriting: "Songwriting",
  presetMixOnly: "Mix Only",
  showAll: "Show credits",
  mixing: "Mixing Engineer",
  mastering: "Mastering Engineer",
  producer: "Producer",
  recording: "Recording Engineer",
  writer: "Composer / Writer",
  arranger: "Arranger",
  inRows: "Show in track rows",
  inPlayer: "Show badge in player bar",
  loading: "Loading credits…",
  noData: "No credits available for selected roles",
  menuEntry: "Inline Credits — Settings",
};

const ROLE_DEFS = [
  { cfgKey: "showMixing", field: "mixing", tag: "Mix", cls: "ctc-tag--mix", label: STR.mixing },
  { cfgKey: "showMastering", field: "mastering", tag: "Master", cls: "ctc-tag--master", label: STR.mastering },
  { cfgKey: "showProducer", field: "producer", tag: "Prod", cls: "ctc-tag--prod", label: STR.producer },
  { cfgKey: "showRecording", field: "recording", tag: "Rec", cls: "ctc-tag--rec", label: STR.recording },
  { cfgKey: "showWriter", field: "writer", tag: "Writer", cls: "ctc-tag--writer", label: STR.writer },
  { cfgKey: "showArranger", field: "arranger", tag: "Arr", cls: "ctc-tag--arr", label: STR.arranger },
];

const PRESETS = [
  {
    id: "engineer",
    label: STR.presetEngineer,
    roles: {
      showMixing: true,
      showMastering: true,
      showProducer: true,
      showRecording: false,
      showWriter: false,
      showArranger: false,
    },
  },
  {
    id: "songwriting",
    label: STR.presetSongwriting,
    roles: {
      showMixing: false,
      showMastering: false,
      showProducer: true,
      showRecording: false,
      showWriter: true,
      showArranger: true,
    },
  },
  {
    id: "mixOnly",
    label: STR.presetMixOnly,
    roles: {
      showMixing: true,
      showMastering: false,
      showProducer: false,
      showRecording: false,
      showWriter: false,
      showArranger: false,
    },
  },
];

const DEFAULT_CFG = {
  enabled: true,
  showMixing: true,
  showMastering: true,
  showProducer: true,
  showRecording: false,
  showWriter: false,
  showArranger: false,
  showInRows: true,
  showInPlayer: true,
};

function loadConfig() {
  try {
    const raw =
      localStorage.getItem(STORAGE_CFG_KEY) ||
      localStorage.getItem("cider-inline-credits:cfg:v1") ||
      localStorage.getItem("cider-track-credits:cfg:v1");
    if (!raw) return { ...DEFAULT_CFG };
    return { ...DEFAULT_CFG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CFG };
  }
}

function saveConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_CFG_KEY, JSON.stringify(cfg));
  } catch {}
}

function getActivePresetId(cfg) {
  for (const p of PRESETS) {
    const matches = Object.entries(p.roles).every(([k, v]) => Boolean(cfg[k]) === v);
    if (matches) return p.id;
  }
  return null;
}

// Persistent LRU-ish cache: catalogSongId -> { mixing, mastering, producer, recording, writer, arranger, ts }
const memoryCache = new Map();
const libraryToCatalogMap = new Map();
const inFlight = new Map();
let detectedStorefront = null;
let cacheDirty = false;
let cacheSaveTimer = null;

function emptyCredits() {
  return {
    mixing: [],
    mastering: [],
    producer: [],
    recording: [],
    writer: [],
    arranger: [],
    ts: Date.now(),
  };
}

function hasAnyCredit(entry) {
  if (!entry) return false;
  return ROLE_DEFS.some((d) => Array.isArray(entry[d.field]) && entry[d.field].length > 0);
}

function loadCache() {
  try {
    const raw = localStorage.getItem(STORAGE_CACHE_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    const now = Date.now();
    for (const [id, entry] of Object.entries(obj)) {
      if (!entry || typeof entry.ts !== "number") continue;
      const ttl = hasAnyCredit(entry) ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS;
      if (now - entry.ts < ttl) {
        memoryCache.set(id, entry);
      }
    }
  } catch {}
}

function scheduleCacheSave() {
  cacheDirty = true;
  if (cacheSaveTimer) return;
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null;
    if (!cacheDirty) return;
    cacheDirty = false;
    try {
      const entries = [...memoryCache.entries()];
      if (entries.length > CACHE_MAX_ENTRIES) {
        entries.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
        entries.length = CACHE_MAX_ENTRIES;
      }
      localStorage.setItem(STORAGE_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {}
  }, 1500);
}

// Parse Apple Music relationships.credits.data into 6 engineering & songwriting groups
function parseCreditsFromSong(song) {
  const categories = song?.relationships?.credits?.data || [];
  const mixingPrimary = [];
  const mixingFallback = [];
  const masteringPrimary = [];
  const masteringFallback = [];
  const producerPrimary = [];
  const producerFallback = [];
  const recordingPrimary = [];
  const recordingFallback = [];
  const writerList = [];
  const arrangerList = [];

  const pushUnique = (arr, name) => {
    if (name && !arr.includes(name)) arr.push(name);
  };

  for (const cat of categories) {
    const artists = cat?.relationships?.["credit-artists"]?.data || [];
    for (const artist of artists) {
      const name = artist?.attributes?.name?.trim();
      const roles = artist?.attributes?.roleNames || [];
      if (!name || !Array.isArray(roles)) continue;

      for (const rawRole of roles) {
        const role = String(rawRole || "").trim();
        if (!role) continue;

        // Mixing
        if (/\bmix(ed|ing)?(\s+engineer)?\b|\bmixer\b/i.test(role)) {
          if (!/\bassistant\b|\bimmersive\b|\batmos\b|\bspatial\b|\bmaster/i.test(role)) {
            pushUnique(mixingPrimary, name);
          } else if (!/\bmaster/i.test(role)) {
            pushUnique(mixingFallback, name);
          }
        }

        // Mastering
        if (/\bmaster(ed|ing)?(\s+engineer)?\b/i.test(role)) {
          if (!/\bassistant\b/i.test(role)) {
            pushUnique(masteringPrimary, name);
          } else {
            pushUnique(masteringFallback, name);
          }
        }

        // Producer
        if (/\bproducer\b/i.test(role)) {
          if (
            !/\bexecutive\b|\bassistant\b|\bassociate\b|\badditional\b|\bvocal\s+producer\b|\bco-executive\b/i.test(
              role
            )
          ) {
            pushUnique(producerPrimary, name);
          } else {
            pushUnique(producerFallback, name);
          }
        }

        // Recording Engineer
        if (/\brecording\s+engineer\b|\btracking\s+engineer\b|\bvocal\s+engineer\b/i.test(role)) {
          if (!/\bassistant\b/i.test(role)) {
            pushUnique(recordingPrimary, name);
          } else {
            pushUnique(recordingFallback, name);
          }
        } else if (/^(audio\s+|sound\s+|studio\s+)?engineer$/i.test(role)) {
          pushUnique(recordingFallback, name);
        }

        // Composer / Songwriter / Lyricist
        if (/\bcomposer\b|\bsongwriter\b|\blyricist\b|\bwriter\b/i.test(role)) {
          pushUnique(writerList, name);
        }

        // Arranger
        if (/\barranger\b|\bstring\s+arranger\b|\bvocal\s+arranger\b|\bhorn\s+arranger\b/i.test(role)) {
          pushUnique(arrangerList, name);
        }
      }
    }
  }

  return {
    mixing: mixingPrimary.length ? mixingPrimary : mixingFallback,
    mastering: masteringPrimary.length ? masteringPrimary : masteringFallback,
    producer: producerPrimary.length ? producerPrimary : producerFallback,
    recording: recordingPrimary.length ? recordingPrimary : recordingFallback,
    writer: writerList,
    arranger: arrangerList,
    ts: Date.now(),
  };
}

function extractStorefrontFromHref(href) {
  if (typeof href !== "string") return null;
  const m = href.match(/\/v1\/catalog\/([a-z]{2})\//i) || href.match(/music\.apple\.com\/([a-z]{2})\//i);
  return m ? m[1].toLowerCase() : null;
}

function getStorefront() {
  if (detectedStorefront) return detectedStorefront;
  try {
    const store = window.__PLUGINSYS__?.Stores?.appleMusicStore;
    const sf =
      store?.storefrontId ||
      store?.storefront ||
      extractStorefrontFromHref(store?.nowPlayingItem?.href) ||
      extractStorefrontFromHref(store?.nowPlayingItem?.attributes?.url);
    if (sf) {
      detectedStorefront = sf;
      return sf;
    }
  } catch {}
  try {
    const mk = window.MusicKit?.getInstance?.();
    if (mk?.storefrontId) {
      detectedStorefront = mk.storefrontId;
      return mk.storefrontId;
    }
  } catch {}
  try {
    const ref = window.CiderApp?.config?.getRef?.();
    const sf = ref?.storefront || ref?.general?.storefront || window.CiderApp?.musicKitStore?.profile?.storefront;
    if (sf) {
      detectedStorefront = sf;
      return sf;
    }
  } catch {}
  return "us";
}

async function callV3(path, params) {
  const fn = window.CiderApp?.v3 || window.__PLUGINSYS__?.v3;
  if (typeof fn !== "function") throw new Error("CiderApp.v3 is unavailable");
  return await fn(path, params);
}

// Batch queue for catalog song IDs
const pendingBatchIds = new Set();
let batchTimer = null;

function requestCatalogCredits(catalogId) {
  if (!catalogId) return Promise.resolve(null);
  if (memoryCache.has(catalogId)) return Promise.resolve(memoryCache.get(catalogId));
  if (inFlight.has(catalogId)) return inFlight.get(catalogId);

  let resolveFn;
  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });
  promise._resolve = resolveFn;
  inFlight.set(catalogId, promise);
  pendingBatchIds.add(catalogId);

  if (!batchTimer) {
    batchTimer = setTimeout(flushBatchQueue, BATCH_DEBOUNCE_MS);
  }
  return promise;
}

async function flushBatchQueue() {
  batchTimer = null;
  const allIds = [...pendingBatchIds];
  pendingBatchIds.clear();
  if (!allIds.length) return;

  const sf = getStorefront();
  for (let i = 0; i < allIds.length; i += BATCH_SIZE) {
    const chunk = allIds.slice(i, i + BATCH_SIZE);
    await fetchChunk(sf, chunk);
  }
}

async function fetchChunk(storefront, chunk) {
  const resolveId = (id, value) => {
    if (value) {
      memoryCache.set(id, value);
      scheduleCacheSave();
    }
    const p = inFlight.get(id);
    if (p) {
      inFlight.delete(id);
      p._resolve?.(value);
    }
  };

  try {
    const res = await callV3(`/v1/catalog/${storefront}/songs`, {
      ids: chunk.join(","),
      include: "credits",
      l: "en-GB",
    });
    const songs = res?.data?.data || res?.data || [];
    const found = new Set();
    if (Array.isArray(songs)) {
      for (const song of songs) {
        if (!song?.id) continue;
        const sfFromSong = extractStorefrontFromHref(song.href);
        if (sfFromSong && !detectedStorefront) detectedStorefront = sfFromSong;
        found.add(String(song.id));
        resolveId(String(song.id), parseCreditsFromSong(song));
      }
    }
    for (const id of chunk) {
      if (!found.has(id)) {
        resolveId(id, emptyCredits());
      }
    }
  } catch {
    for (const id of chunk) {
      try {
        const res = await callV3(`/v1/catalog/${storefront}/songs/${id}`, {
          include: "credits",
          l: "en-GB",
        });
        const song = res?.data?.data?.[0] || res?.data?.[0];
        resolveId(id, song ? parseCreditsFromSong(song) : emptyCredits());
      } catch {
        resolveId(id, null);
      }
    }
  }
}

async function resolveLibrarySongToCatalogId(libId) {
  if (libraryToCatalogMap.has(libId)) return libraryToCatalogMap.get(libId);
  try {
    const res = await callV3(`/v1/me/library/songs/${libId}`, {
      include: "catalog",
      l: "en-GB",
    });
    const song = res?.data?.data?.[0] || res?.data?.[0];
    const catSong = song?.relationships?.catalog?.data?.[0];
    const sfFromCat = extractStorefrontFromHref(catSong?.href);
    if (sfFromCat && !detectedStorefront) detectedStorefront = sfFromCat;
    const catId = catSong?.id || song?.attributes?.playParams?.catalogId || null;
    libraryToCatalogMap.set(libId, catId);
    return catId;
  } catch {
    libraryToCatalogMap.set(libId, null);
    return null;
  }
}

async function getCreditsForItem(itemId, itemType) {
  if (!itemId) return null;
  const idStr = String(itemId);
  if (itemType === "library-songs" || idStr.startsWith("i.")) {
    const catId = await resolveLibrarySongToCatalogId(idStr);
    if (!catId) return null;
    return await requestCatalogCredits(String(catId));
  }
  return await requestCatalogCredits(idStr);
}

const SLIDERS_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><line x1="3" y1="2.5" x2="3" y2="13.5"/><circle cx="3" cy="6" r="1.7" fill="currentColor"/><line x1="8" y1="2.5" x2="8" y2="13.5"/><circle cx="8" cy="10.5" r="1.7" fill="currentColor"/><line x1="13" y1="2.5" x2="13" y2="13.5"/><circle cx="13" cy="5" r="1.7" fill="currentColor"/></svg>`;

function injectStyles() {
  const existing = document.getElementById("ctc-styles");
  if (existing) existing.remove();
  const style = document.createElement("style");
  style.id = "ctc-styles";
  style.textContent = `
    .ctc-title-host {
      position: relative !important;
      box-sizing: border-box !important;
      min-width: 0 !important;
    }
    .ctc-row-credits {
      position: absolute;
      right: 8px;
      top: 50%;
      transform: translateY(-50%);
      display: inline-flex;
      align-items: center;
      gap: 8px;
      overflow: hidden;
      white-space: nowrap;
      font-size: 11.5px;
      line-height: 1.25;
      color: inherit;
      opacity: 0.68;
      pointer-events: auto;
      z-index: 2;
      transition: opacity 0.15s ease;
    }
    .ri-list-item:hover .ctc-row-credits,
    .ctc-row-credits:hover {
      opacity: 0.96;
    }
    .ctc-chip {
      display: inline-flex;
      align-items: baseline;
      gap: 4px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ctc-tag {
      font-size: 9.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 1px 4px;
      border-radius: 4px;
      background: rgba(128, 128, 140, 0.22);
      color: inherit;
      flex-shrink: 0;
    }
    .ctc-tag--mix {
      background: rgba(70, 155, 255, 0.2);
      color: #8cc8ff;
    }
    .ctc-tag--master {
      background: rgba(160, 110, 255, 0.2);
      color: #cba6ff;
    }
    .ctc-tag--prod {
      background: rgba(70, 205, 140, 0.2);
      color: #8ee5b8;
    }
    .ctc-tag--rec {
      background: rgba(245, 175, 75, 0.2);
      color: #ffd08a;
    }
    .ctc-tag--writer {
      background: rgba(245, 115, 155, 0.2);
      color: #ffa6c2;
    }
    .ctc-tag--arr {
      background: rgba(75, 205, 215, 0.2);
      color: #8ee8ee;
    }
    .ctc-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ctc-compact-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 5px;
      border: 1px solid rgba(128, 128, 145, 0.28);
      background: rgba(128, 128, 145, 0.14);
      color: inherit;
      font-size: 10.5px;
      font-weight: 500;
      cursor: default;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .ctc-compact-pill:hover {
      background: rgba(128, 128, 145, 0.26);
      border-color: rgba(128, 128, 145, 0.45);
    }

    /* Compact "Credits" pill placed right outside the bottom player track card (zero text overlap) */
    .ctc-lcd-badge {
      position: fixed;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      padding: 0 9px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.06);
      backdrop-filter: blur(10px);
      color: rgba(255, 255, 255, 0.82);
      font-size: 11px;
      font-weight: 500;
      line-height: 1;
      letter-spacing: 0.01em;
      cursor: pointer;
      user-select: none;
      z-index: 9000;
      transform: translateY(-50%);
      transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, opacity 0.15s ease;
    }
    .ctc-lcd-badge:hover {
      background: rgba(255, 255, 255, 0.14);
      border-color: rgba(255, 255, 255, 0.28);
      color: #ffffff;
    }
    .ctc-lcd-badge.is-off {
      opacity: 0.42;
    }
    .ctc-lcd-badge.is-empty {
      opacity: 0.5;
    }
    .ctc-lcd-badge.is-icon-only {
      padding: 0 6px;
    }
    .ctc-lcd-badge.is-icon-only .ctc-lcd-label {
      display: none;
    }

    /* Rich hover card for both track rows and bottom player badge */
    .ctc-hover-card {
      position: fixed;
      z-index: 10002;
      max-width: 380px;
      min-width: 210px;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid rgba(255, 255, 255, 0.15);
      background: rgba(20, 20, 24, 0.96);
      backdrop-filter: blur(18px);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.62);
      color: #f2f2f6;
      font-size: 12px;
      line-height: 1.4;
      pointer-events: none;
      opacity: 0;
      transform: translateY(4px);
      transition: opacity 0.12s ease, transform 0.12s ease;
    }
    .ctc-hover-card.is-visible {
      opacity: 1;
      transform: translateY(0);
    }
    .ctc-hover-header {
      font-size: 11px;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.55);
      margin-bottom: 6px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ctc-hover-row {
      display: flex;
      align-items: baseline;
      gap: 8px;
      margin-top: 4px;
    }
    .ctc-hover-row:first-of-type {
      margin-top: 0;
    }
    .ctc-hover-names {
      color: rgba(255, 255, 255, 0.92);
      word-break: break-word;
    }
    .ctc-hover-empty {
      color: rgba(255, 255, 255, 0.5);
      font-size: 11.5px;
    }

    /* Settings popover */
    .ctc-popover {
      position: fixed;
      z-index: 10003;
      min-width: 246px;
      padding: 11px 13px;
      border-radius: 11px;
      border: 1px solid rgba(255, 255, 255, 0.15);
      background: rgba(22, 22, 26, 0.96);
      backdrop-filter: blur(18px);
      box-shadow: 0 12px 34px rgba(0, 0, 0, 0.62);
      color: #f0f0f4;
      font-size: 12px;
      display: none;
      flex-direction: column;
      gap: 6px;
    }
    .ctc-popover.is-open {
      display: flex;
    }
    .ctc-popover-title {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: rgba(255, 255, 255, 0.55);
      margin-bottom: 1px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .ctc-popover-kbd {
      font-size: 10px;
      opacity: 0.65;
      font-weight: 400;
      text-transform: none;
    }
    .ctc-presets {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin: 2px 0;
    }
    .ctc-preset-btn {
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.13);
      background: rgba(255, 255, 255, 0.05);
      color: rgba(255, 255, 255, 0.78);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    .ctc-preset-btn:hover {
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
    }
    .ctc-preset-btn.is-active {
      background: rgba(120, 190, 255, 0.2);
      border-color: rgba(140, 204, 255, 0.55);
      color: #d6ecff;
    }
    .ctc-check-row {
      display: flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      user-select: none;
      padding: 2px 0;
    }
    .ctc-check-row input {
      accent-color: #78beff;
      cursor: pointer;
    }
    .ctc-divider {
      height: 1px;
      background: rgba(255, 255, 255, 0.09);
      margin: 2px 0;
    }
    .ctc-hidden {
      display: none !important;
    }
  `;
  document.head.appendChild(style);
}

function buildRoleChips(credits, cfg) {
  if (!credits) return [];
  const chips = [];
  for (const def of ROLE_DEFS) {
    if (cfg[def.cfgKey] && credits[def.field]?.length) {
      chips.push({ cls: def.cls, tag: def.tag, names: credits[def.field].join(", ") });
    }
  }
  return chips;
}

function startPlugin() {
  injectStyles();
  loadCache();
  const cfg = loadConfig();

  // Shared hover card
  const hoverCard = document.createElement("div");
  hoverCard.className = "ctc-hover-card";
  document.body.appendChild(hoverCard);

  function showHoverCard(anchorEl, credits, headerText = "") {
    if (popover.classList.contains("is-open")) return;
    const chips = buildRoleChips(credits, cfg);
    hoverCard.innerHTML = "";
    if (headerText) {
      const hdr = document.createElement("div");
      hdr.className = "ctc-hover-header";
      hdr.textContent = headerText;
      hoverCard.appendChild(hdr);
    }
    if (!chips.length) {
      const empty = document.createElement("div");
      empty.className = "ctc-hover-empty";
      empty.textContent = credits === null ? STR.loading : STR.noData;
      hoverCard.appendChild(empty);
    } else {
      for (const c of chips) {
        const row = document.createElement("div");
        row.className = "ctc-hover-row";
        const tag = document.createElement("span");
        tag.className = `ctc-tag ${c.cls}`;
        tag.textContent = c.tag;
        const names = document.createElement("span");
        names.className = "ctc-hover-names";
        names.textContent = c.names;
        row.append(tag, names);
        hoverCard.appendChild(row);
      }
    }

    hoverCard.style.left = "-9999px";
    hoverCard.style.top = "-9999px";
    hoverCard.classList.add("is-visible");

    const ar = anchorEl.getBoundingClientRect();
    const cr = hoverCard.getBoundingClientRect();
    const left = Math.max(10, Math.min(window.innerWidth - cr.width - 10, ar.right - cr.width));
    const preferAbove = ar.top > cr.height + 16;
    const top = preferAbove ? ar.top - cr.height - 8 : ar.bottom + 8;

    hoverCard.style.left = `${left}px`;
    hoverCard.style.top = `${Math.max(10, top)}px`;
  }

  function hideHoverCard() {
    hoverCard.classList.remove("is-visible");
  }

  // Track row management (virtual-scroller safe: tracks bound itemId per DOM node)
  const rowState = new Map(); // rowEl -> { itemId, itemType, titleSection, badge, credits, observed }

  const intersectionObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const row = entry.target;
        intersectionObserver.unobserve(row);
        populateRow(row);
      }
    },
    { rootMargin: "200px 0px" }
  );

  function renderRowBadge(state) {
    const { titleSection, badge, credits } = state;
    if (!cfg.enabled || !cfg.showInRows) {
      badge.classList.add("ctc-hidden");
      badge.innerHTML = "";
      titleSection.style.paddingRight = "";
      return;
    }

    const chips = buildRoleChips(credits, cfg);
    if (!chips.length) {
      badge.classList.add("ctc-hidden");
      badge.innerHTML = "";
      titleSection.style.paddingRight = "";
      return;
    }

    const sectionWidth = titleSection.clientWidth || 0;
    const minTitleWidth = sectionWidth < 340 ? Math.max(130, Math.floor(sectionWidth * 0.56)) : 190;
    const availForCredits = Math.max(0, sectionWidth - minTitleWidth - 16);

    badge.classList.remove("ctc-hidden");
    badge.innerHTML = "";

    if (sectionWidth > 0 && availForCredits < 140) {
      badge.style.maxWidth = `${Math.max(72, availForCredits)}px`;
      const pill = document.createElement("span");
      pill.className = "ctc-compact-pill";
      pill.innerHTML = `${SLIDERS_SVG}<span>Credits</span>`;
      badge.appendChild(pill);
    } else {
      badge.style.maxWidth =
        availForCredits > 0 ? `${Math.min(availForCredits, Math.floor(sectionWidth * 0.62))}px` : "54%";
      const maxInline =
        availForCredits > 0 && availForCredits < 260 ? 1 : availForCredits > 0 && availForCredits < 420 ? 2 : 3;
      const visibleChips = chips.slice(0, maxInline);
      for (const c of visibleChips) {
        const wrap = document.createElement("span");
        wrap.className = "ctc-chip";
        const tag = document.createElement("span");
        tag.className = `ctc-tag ${c.cls}`;
        tag.textContent = c.tag;
        const name = document.createElement("span");
        name.className = "ctc-name";
        name.textContent = c.names;
        wrap.append(tag, name);
        badge.appendChild(wrap);
      }
      if (visibleChips.length < chips.length) {
        const more = document.createElement("span");
        more.className = "ctc-tag";
        more.textContent = `+${chips.length - visibleChips.length}`;
        badge.appendChild(more);
      }
    }

    requestAnimationFrame(() => {
      if (!badge.isConnected || badge.classList.contains("ctc-hidden")) {
        titleSection.style.paddingRight = "";
        return;
      }
      const w = badge.offsetWidth;
      titleSection.style.paddingRight = w > 0 ? `${w + 18}px` : "";
    });
  }

  function ensureRowBadge(row) {
    const titleSection = row.querySelector(".title-section");
    if (!titleSection) return null;
    titleSection.classList.add("ctc-title-host");
    let badge = titleSection.querySelector(":scope > .ctc-row-credits");
    if (!badge) {
      badge = document.createElement("div");
      badge.className = "ctc-row-credits ctc-hidden";
      badge.addEventListener("mousedown", (e) => e.stopPropagation());
      badge.addEventListener("click", (e) => e.stopPropagation());
      badge.addEventListener("mouseenter", () => {
        const st = rowState.get(row);
        if (st?.credits) showHoverCard(badge, st.credits);
      });
      badge.addEventListener("mouseleave", hideHoverCard);
      titleSection.appendChild(badge);
    }
    return { titleSection, badge };
  }

  async function populateRow(row) {
    const itemId = row.getAttribute("data-item-id");
    const itemType = row.getAttribute("data-item-type") || "songs";
    if (!itemId) return;
    if (itemType !== "songs" && itemType !== "library-songs") return;

    const parts = ensureRowBadge(row);
    if (!parts) return;

    const state = rowState.get(row) || {
      itemId,
      itemType,
      titleSection: parts.titleSection,
      badge: parts.badge,
      credits: null,
    };
    state.itemId = itemId;
    state.itemType = itemType;
    state.titleSection = parts.titleSection;
    state.badge = parts.badge;
    state.credits = null;
    rowState.set(row, state);

    const credits = await getCreditsForItem(itemId, itemType);
    // Guard against disconnected or recycled DOM nodes (virtual list scrolling)
    if (!row.isConnected || row.getAttribute("data-item-id") !== itemId) {
      if (!row.isConnected) rowState.delete(row);
      return;
    }
    state.credits = credits;
    renderRowBadge(state);
  }

  function scanRows() {
    if (!cfg.enabled || !cfg.showInRows) return;
    const rows = document.querySelectorAll(
      '.ri-list-item[data-item-id][data-item-type="songs"], .ri-list-item[data-item-id][data-item-type="library-songs"]'
    );
    for (const row of rows) {
      const itemId = row.getAttribute("data-item-id");
      const itemType = row.getAttribute("data-item-type") || "songs";
      const existing = rowState.get(row);
      if (existing && existing.itemId === itemId) continue;

      // Clear stale badge immediately if Vue recycled this row DOM node for a new song
      if (existing) {
        existing.badge.classList.add("ctc-hidden");
        existing.badge.innerHTML = "";
        existing.titleSection.style.paddingRight = "";
        existing.itemId = itemId;
        existing.itemType = itemType;
        existing.credits = null;
      } else {
        const parts = ensureRowBadge(row);
        if (!parts) continue;
        rowState.set(row, {
          itemId,
          itemType,
          titleSection: parts.titleSection,
          badge: parts.badge,
          credits: null,
        });
      }
      intersectionObserver.observe(row);
    }
    for (const row of rowState.keys()) {
      if (!row.isConnected) rowState.delete(row);
    }
  }

  // Bottom LCD player compact "Credits" badge
  let currentNowPlayingId = null;
  let currentNowPlayingTitle = "";
  let currentNowPlayingCredits = null;
  let lcdBadgeEl = null;

  function findLcdContainer() {
    const imgs = [...document.querySelectorAll("img")].filter((img) => {
      const r = img.getBoundingClientRect();
      return (
        r.top > window.innerHeight - 105 &&
        r.width >= 30 &&
        r.width <= 68 &&
        r.height >= 30 &&
        r.height <= 68 &&
        Math.abs(r.width - r.height) <= 6 &&
        r.left > 120 &&
        r.right < window.innerWidth - 120
      );
    });
    for (const img of imgs) {
      let cur = img.parentElement;
      for (let i = 0; i < 6 && cur; i++) {
        const r = cur.getBoundingClientRect();
        if (
          r.width >= 220 &&
          r.width <= Math.min(760, window.innerWidth * 0.58) &&
          r.height >= 38 &&
          r.height <= 72
        ) {
          return cur;
        }
        cur = cur.parentElement;
      }
    }
    return null;
  }

  function positionLcdBadge(lcd, badge) {
    if (!lcd || !lcd.isConnected) {
      badge.classList.add("ctc-hidden");
      return;
    }
    const r = lcd.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom > window.innerHeight + 10 || r.top < window.innerHeight - 130) {
      badge.classList.add("ctc-hidden");
      return;
    }
    // Check free space to the right of the bordered track card (before volume/cast controls)
    let nearestRightObstacle = window.innerWidth - 16;
    const controls = document.querySelectorAll("button, input[type='range'], [role='slider'], [class*='volume']");
    for (const el of controls) {
      if (badge.contains(el) || el === badge || lcd.contains(el)) continue;
      const cr = el.getBoundingClientRect();
      if (!cr.width || !cr.height) continue;
      if (cr.top > r.bottom || cr.bottom < r.top) continue;
      if (cr.left >= r.right - 2 && cr.left < nearestRightObstacle) {
        nearestRightObstacle = cr.left;
      }
    }
    const freeSpace = nearestRightObstacle - r.right;
    if (freeSpace < 34) {
      badge.classList.add("ctc-hidden");
      return;
    }
    badge.classList.toggle("is-icon-only", freeSpace < 84);
    badge.style.left = `${Math.round(r.right + 10)}px`;
    badge.style.top = `${Math.round(r.top + r.height / 2)}px`;
  }

  let lcdTargetEl = null;

  function updateLcdBadgeState() {
    if (!lcdBadgeEl) return;
    if (!cfg.showInPlayer) {
      lcdBadgeEl.classList.add("ctc-hidden");
      return;
    }
    if (!lcdTargetEl || !lcdTargetEl.isConnected) {
      lcdTargetEl = findLcdContainer();
    }
    if (!lcdTargetEl) {
      lcdBadgeEl.classList.add("ctc-hidden");
      return;
    }
    lcdBadgeEl.classList.remove("ctc-hidden");
    lcdBadgeEl.classList.toggle("is-off", !cfg.enabled);
    const hasAny = buildRoleChips(currentNowPlayingCredits, cfg).length > 0;
    lcdBadgeEl.classList.toggle("is-empty", currentNowPlayingCredits !== null && !hasAny);
    positionLcdBadge(lcdTargetEl, lcdBadgeEl);
  }

  function ensureLcdBadge() {
    if (!lcdTargetEl || !lcdTargetEl.isConnected) {
      lcdTargetEl = findLcdContainer();
    }
    if (!lcdBadgeEl || !lcdBadgeEl.isConnected) {
      let badge = document.querySelector("body > .ctc-lcd-badge");
      if (!badge) {
        badge = document.createElement("button");
        badge.type = "button";
        badge.className = "ctc-lcd-badge ctc-hidden";
        badge.innerHTML = `${SLIDERS_SVG}<span class="ctc-lcd-label">Credits</span>`;
        badge.addEventListener("mousedown", (e) => e.stopPropagation());
        badge.addEventListener("mouseenter", () => {
          showHoverCard(badge, currentNowPlayingCredits, currentNowPlayingTitle);
        });
        badge.addEventListener("mouseleave", hideHoverCard);
        badge.addEventListener("click", (e) => {
          e.stopPropagation();
          hideHoverCard();
          togglePopover(badge);
        });
        badge.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          cfg.enabled = !cfg.enabled;
          saveConfig(cfg);
          rerenderAll();
          if (popover.classList.contains("is-open")) buildPopoverContent();
        });
        document.body.appendChild(badge);
      }
      lcdBadgeEl = badge;
    }
    updateLcdBadgeState();
    return lcdBadgeEl;
  }

  function extractItemInfo(item) {
    if (!item) return null;
    const sf = extractStorefrontFromHref(item.href) || extractStorefrontFromHref(item.attributes?.url);
    if (sf && !detectedStorefront) detectedStorefront = sf;
    const playParams = item.attributes?.playParams || item.playParams;
    const id = playParams?.catalogId || playParams?.id || item.id || item.catalogId;
    if (!id) return null;
    const type = item.type || (String(id).startsWith("i.") ? "library-songs" : "songs");
    const name = item.attributes?.name || item.title || item.name || "";
    const artist = item.attributes?.artistName || item.artistName || "";
    const title = name && artist ? `${name} — ${artist}` : name;
    return { id: String(id), type, title };
  }

  function getNowPlayingSongInfo() {
    try {
      const item = window.__PLUGINSYS__?.Stores?.appleMusicStore?.nowPlayingItem;
      const info = extractItemInfo(item);
      if (info) return info;
    } catch {}
    try {
      const item =
        window.MusicKit?.getInstance?.()?.nowPlayingItem ||
        window.CiderApp?.store?.nowPlayingItem ||
        window.CiderApp?.appState?.nowPlayingItem;
      const info = extractItemInfo(item);
      if (info) return info;
    } catch {}
    return null;
  }

  async function refreshNowPlaying() {
    ensureLcdBadge();
    const info = getNowPlayingSongInfo();
    if (!info?.id) {
      updateLcdBadgeState();
      return;
    }
    if (info.id !== currentNowPlayingId) {
      currentNowPlayingId = info.id;
      currentNowPlayingTitle = info.title || "";
      currentNowPlayingCredits = null;
      updateLcdBadgeState();
      const credits = await getCreditsForItem(info.id, info.type);
      if (currentNowPlayingId !== info.id) return;
      currentNowPlayingCredits = credits;
    }
    updateLcdBadgeState();
  }

  function rerenderAll() {
    for (const [row, state] of rowState.entries()) {
      if (!row.isConnected) {
        rowState.delete(row);
        continue;
      }
      renderRowBadge(state);
    }
    if (cfg.enabled && cfg.showInRows) {
      scanRows();
    }
    refreshNowPlaying();
  }

  // Settings Popover
  const popover = document.createElement("div");
  popover.className = "ctc-popover";
  document.body.appendChild(popover);

  function buildPopoverContent() {
    popover.innerHTML = "";
    const title = document.createElement("div");
    title.className = "ctc-popover-title";
    title.innerHTML = `<span>${STR.title}</span><span class="ctc-popover-kbd">Alt+C</span>`;
    popover.appendChild(title);

    // Quick Presets row
    const presetRow = document.createElement("div");
    presetRow.className = "ctc-presets";
    const activePreset = getActivePresetId(cfg);
    for (const p of PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `ctc-preset-btn${activePreset === p.id ? " is-active" : ""}`;
      btn.textContent = p.label;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        Object.assign(cfg, p.roles);
        cfg.enabled = true;
        saveConfig(cfg);
        rerenderAll();
        buildPopoverContent();
      });
      presetRow.appendChild(btn);
    }
    popover.appendChild(presetRow);

    const d0 = document.createElement("div");
    d0.className = "ctc-divider";
    popover.appendChild(d0);

    const addToggle = (key, label, tagDef = null) => {
      const row = document.createElement("label");
      row.className = "ctc-check-row";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = !!cfg[key];
      input.addEventListener("change", () => {
        cfg[key] = input.checked;
        saveConfig(cfg);
        rerenderAll();
        buildPopoverContent();
      });
      row.appendChild(input);
      if (tagDef) {
        const tag = document.createElement("span");
        tag.className = `ctc-tag ${tagDef.cls}`;
        tag.textContent = tagDef.tag;
        row.appendChild(tag);
      }
      const span = document.createElement("span");
      span.textContent = label;
      row.appendChild(span);
      popover.appendChild(row);
    };

    addToggle("enabled", STR.showAll);
    const d1 = document.createElement("div");
    d1.className = "ctc-divider";
    popover.appendChild(d1);

    for (const def of ROLE_DEFS) {
      addToggle(def.cfgKey, def.label, def);
    }

    const d2 = document.createElement("div");
    d2.className = "ctc-divider";
    popover.appendChild(d2);

    addToggle("showInRows", STR.inRows);
    addToggle("showInPlayer", STR.inPlayer);
  }

  function positionPopover(anchorEl) {
    const popW = 246;
    if (!anchorEl || anchorEl === document.body) {
      popover.style.left = `${Math.max(10, Math.round((window.innerWidth - popW) / 2))}px`;
      popover.style.bottom = "auto";
      popover.style.top = "90px";
      return;
    }
    const r = anchorEl.getBoundingClientRect();
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, r.right - popW));
    const openUp = r.bottom + 340 > window.innerHeight;
    popover.style.left = `${left}px`;
    if (openUp) {
      popover.style.top = "auto";
      popover.style.bottom = `${window.innerHeight - r.top + 8}px`;
    } else {
      popover.style.bottom = "auto";
      popover.style.top = `${r.bottom + 8}px`;
    }
  }

  function togglePopover(anchorEl) {
    const isOpen = popover.classList.contains("is-open");
    if (isOpen) {
      popover.classList.remove("is-open");
    } else {
      buildPopoverContent();
      positionPopover(anchorEl);
      popover.classList.add("is-open");
    }
  }

  document.addEventListener("click", (e) => {
    if (!popover.classList.contains("is-open")) return;
    if (popover.contains(e.target)) return;
    if (lcdBadgeEl && lcdBadgeEl.contains(e.target)) return;
    popover.classList.remove("is-open");
  });

  // Fallback entry in Cider's main menu if bottom badge is hidden
  try {
    window.__PLUGINSYS__?.Components?.MainMenu?.addMenuEntry?.({
      label: STR.menuEntry,
      onClick() {
        const anchor = lcdBadgeEl && lcdBadgeEl.isConnected ? lcdBadgeEl : document.body;
        togglePopover(anchor);
      },
    });
  } catch {}

  document.addEventListener("keydown", (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyC") {
      e.preventDefault();
      cfg.enabled = !cfg.enabled;
      saveConfig(cfg);
      rerenderAll();
      if (popover.classList.contains("is-open")) buildPopoverContent();
    }
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      for (const state of rowState.values()) {
        if (state.titleSection.isConnected) renderRowBadge(state);
      }
      updateLcdBadgeState();
    }, 150);
  });

  let scanScheduled = false;
  const domObserver = new MutationObserver(() => {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      scanRows();
      if (!lcdBadgeEl || !lcdBadgeEl.isConnected) {
        refreshNowPlaying();
      } else {
        updateLcdBadgeState();
      }
    });
  });
  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-item-id"],
  });

  setInterval(refreshNowPlaying, 1200);

  scanRows();
  refreshNowPlaying();
  console.log(`[${PLUGIN_ID}] Loaded successfully.`);
}

const plugin = {
  ce_prefix: "inline-credits",
  identifier: PLUGIN_ID,
  pluginKitVersion: "4.0.0",
  name: "Inline Credits",
  description:
    "Displays Mixing, Mastering, Producer, Recording, Writer, and Arranger credits inline in track rows and in the bottom player bar.",
  version: "1.0.0",
  author: "miruemu",
  repo: "https://github.com/miruemu/cider-inline-credits",
  CustomElements: {},
  setup() {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startPlugin, { once: true });
    } else {
      startPlugin();
    }
  },
};

export default plugin;
