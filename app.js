/**
 * YeastFactory Mobile Catalog PWA (Zero-Data Public Client v2)
 * - Default primary data source: IndexedDB Vault (+ localStorage mirror) — auto-loads on open with zero file selection
 * - Optional server default file: auto-fetches ./catalog.json when present (e.g. local preview or bundled catalog)
 * - Universal QR Decoder: Hardware BarcodeDetector + pure-JS jsQR fallback (works on iPhone Safari, Android, Desktop)
 * - Supports high-density v2 columnar QR format (1-QR sync for ~85-130 plasmids) & legacy v1 format
 */

const DB_NAME = "yf_mobile_vault_v1";
const DB_VERSION = 1;
const JSQR_FALLBACK_URLS = [
  "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js",
  "https://unpkg.com/jsqr@1.4.0/dist/jsQR.js",
];

// Default initial chosen in the app (Storage sheet). Used as fallback owner for payloads without `u`.
let DEFAULT_USER_INITIAL = "";
function getFallbackUser() {
  return DEFAULT_USER_INITIAL || "AM";
}

function normalizeInitial(val) {
  return String(val || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
}

function esc(val) {
  return String(val ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

/* ------------------------------------------------------------------------- */
/* IndexedDB Vault + Persistent Storage                                      */
/* ------------------------------------------------------------------------- */
function openVaultDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("kv")) {
        db.createObjectStore("kv");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key, fallback = null, mirrorLocalStorage = true) {
  try {
    const db = await openVaultDb();
    return await new Promise((resolve) => {
      const tx = db.transaction("kv", "readonly");
      const req = tx.objectStore("kv").get(key);
      req.onsuccess = () => resolve(req.result !== undefined ? req.result : fallback);
      req.onerror = () => resolve(fallback);
    });
  } catch {
    if (!mirrorLocalStorage) return fallback;
    try {
      const raw = localStorage.getItem(`yf_${key}`);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
}

async function idbSet(key, value, mirrorLocalStorage = true) {
  if (mirrorLocalStorage) {
    try {
      localStorage.setItem(`yf_${key}`, JSON.stringify(value));
    } catch {}
  }
  try {
    const db = await openVaultDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
}

/* ------------------------------------------------------------------------- */
/* Ensure Pure-JS QR Decoder (jsQR) is Loaded                                */
/* ------------------------------------------------------------------------- */
let _jsQrLoadingPromise = null;
async function ensureJsQrLoaded() {
  if (typeof window.jsQR === "function") return window.jsQR;
  if (_jsQrLoadingPromise) return _jsQrLoadingPromise;

  _jsQrLoadingPromise = (async () => {
    for (const url of JSQR_FALLBACK_URLS) {
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = url;
          s.crossOrigin = "anonymous";
          s.onload = () => resolve();
          s.onerror = () => reject(new Error(`Failed to load ${url}`));
          document.head.appendChild(s);
        });
        if (typeof window.jsQR === "function") return window.jsQR;
      } catch {}
    }
    return null;
  })();

  const fn = await _jsQrLoadingPromise;
  if (!fn) _jsQrLoadingPromise = null;
  return fn;
}

/* ------------------------------------------------------------------------- */
/* v2 Columnar Unpacker + Base64url Raw DEFLATE Compression                  */
/* ------------------------------------------------------------------------- */
function unpackCatalogPayload(payload) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return payload;
  }
  if (!Array.isArray(payload) || payload.length < 10 || payload[0] !== 2) {
    throw new Error("Unsupported catalog payload version");
  }

  const [, uRaw, ts, ids, names, lvs, stsStr, bps, prmsCol, compsCol, spsCol = []] = payload;
  const u = String(uRaw || getFallbackUser()).trim().toUpperCase() || getFallbackUser();
  const items = [];

  for (let i = 0; i < ids.length; i++) {
    const rawId = ids[i];
    let rid = "";
    if (typeof rawId === "number") {
      rid = rawId === 0 ? "" : `p${u}${String(rawId).padStart(3, "0")}`;
    } else {
      rid = String(rawId || "");
    }

    const lvRaw = String(lvs[i] ?? "L0");
    const colonIdx = lvRaw.indexOf(":");
    const lv = colonIdx >= 0 ? lvRaw.slice(0, colonIdx) : lvRaw;
    const sb = colonIdx >= 0 ? lvRaw.slice(colonIdx + 1) : "";
    const st = (stsStr && stsStr[i]) ? stsStr[i] : (rid ? "V" : "D");

    const item = { id: rid, n: String(names[i] ?? ""), lv, st };
    if (sb) item.sb = sb;
    if (Array.isArray(bps) && bps[i]) item.bp = Number(bps[i]);

    const pStr = String(prmsCol[i] ?? "");
    if (pStr) {
      const pList = [];
      if (pStr.startsWith("~")) {
        const cPos = pStr.indexOf(":");
        let head = cPos >= 0 ? pStr.slice(1, cPos) : pStr.slice(1);
        const tmPart = cPos >= 0 ? pStr.slice(cPos + 1) : "";
        const hasFrag = head.endsWith("F");
        if (hasFrag) head = head.slice(0, -1);
        const [sStr, eStr] = head.split("-");
        const sNum = Number(sStr);
        const eNum = Number(eStr);
        const tmVals = tmPart ? tmPart.split(",") : [];
        if (Number.isFinite(sNum) && Number.isFinite(eNum) && eNum >= sNum) {
          for (let num = sNum, k = 0; num <= eNum; num++, k++) {
            const pObj = {
              id: `m${u}${String(num).padStart(4, "0")}`,
              d: k % 2 === 0 ? "Fwd" : "Rev",
            };
            if (tmVals[k] !== undefined && tmVals[k] !== "") {
              const tv = Number(tmVals[k]);
              if (Number.isFinite(tv)) pObj.tm = tv;
            }
            if (hasFrag) pObj.r = `Frag ${Math.floor(k / 2) + 1}`;
            pList.push(pObj);
          }
        }
      } else {
        for (const tok of pStr.split(";")) {
          if (!tok) continue;
          const parts = tok.split("|");
          const spid = parts[0] || "";
          const pid = /^#\d+$/.test(spid)
            ? `m${u}${String(Number(spid.slice(1))).padStart(4, "0")}`
            : spid;
          const dRaw = parts[1] || "F";
          const dVal = dRaw === "R" ? "Rev" : (dRaw === "F" ? "Fwd" : dRaw);
          const pObj = { id: pid, d: dVal };
          if (parts[2] !== undefined && parts[2] !== "") {
            const tv = Number(parts[2]);
            if (Number.isFinite(tv)) pObj.tm = tv;
          }
          if (parts[3]) {
            pObj.r = parts[3].replace(/^\^/, "Frag ");
          }
          pList.push(pObj);
        }
      }
      if (pList.length > 0) item.p = pList;
    }

    const cStr = String(compsCol[i] ?? "");
    if (cStr) {
      item.c = cStr.split("+").filter(Boolean);
    }

    const spStr = String(Array.isArray(spsCol) ? (spsCol[i] ?? "") : "");
    if (spStr) {
      const spList = [];
      for (const tok of spStr.split(";")) {
        if (!tok) continue;
        const sparts = tok.split("|");
        const sObj = { id: sparts[0] || "", n: sparts[1] || "" };
        if (sparts[2] !== undefined && sparts[2] !== "") {
          const tv = Number(sparts[2]);
          if (Number.isFinite(tv)) sObj.tm = tv;
        }
        spList.push(sObj);
      }
      if (spList.length > 0) item.sp = spList;
    }

    items.push(item);
  }

  return { yf: 1, u, ts: String(ts || ""), items };
}

function b64urlToBytes(b64url) {
  const b64 = String(b64url || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function inflateB64UrlToJson(b64url) {
  const compressed = b64urlToBytes(b64url);
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream not supported in this browser");
  }
  const ds = new DecompressionStream("deflate-raw");
  const stream = new Blob([compressed]).stream().pipeThrough(ds);
  const text = await new Response(stream).text();
  return unpackCatalogPayload(JSON.parse(text));
}

async function deflateJsonToB64Url(obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  const cs = new CompressionStream("deflate-raw");
  const stream = new Blob([raw]).stream().pipeThrough(cs);
  const buf = await new Response(stream).arrayBuffer();
  return bytesToB64url(new Uint8Array(buf));
}

/* ------------------------------------------------------------------------- */
/* Mobile Catalog Application                                                */
/* ------------------------------------------------------------------------- */
class YeastFactoryMobileApp {
  constructor() {
    this.state = {
      lang: "JA",
      packages: {}, // { AM: { yf:1, u:"AM", ts:"...", items:[...] }, RK: ... }
      notes: {},    // { "AM::pAM001": "Box 2 - A5" }
      chunks: {},   // { sid: { total: 2, parts: { 1: "..." } } }
      activeUserTab: "ALL",
      defaultUser: "", // user-chosen default initial (e.g. "AM")
      expanded: new Set(), // open card keys "USER::ID" (session only)
      activeLevelFilter: "ALL",
      query: "",
      isPersisted: false,
      cameraStream: null,
      scanLoopActive: false,
      focusKey: "",
      rememberedFileHandle: null,
    };
    this._scanCanvas = null;
    this._scanCtx = null;
  }

  t(ja, en) {
    return this.state.lang === "JA" ? ja : en;
  }

  toast(msg) {
    const el = document.getElementById("toast-box");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3600);
  }

  setCameraStatus(msg, show = true) {
    const box = document.getElementById("camera-status-box");
    if (!box) return;
    if (!show || !msg) {
      box.hidden = true;
      box.textContent = "";
      return;
    }
    box.hidden = false;
    box.textContent = msg;
  }

  async init() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    this.state.lang = (await idbGet("lang", "JA")) || "JA";
    this.state.packages = (await idbGet("packages", {})) || {};
    this.state.notes = (await idbGet("notes", {})) || {};
    this.state.chunks = (await idbGet("chunks", {})) || {};
    this.state.defaultUser = normalizeInitial(await idbGet("default_user", ""));
    DEFAULT_USER_INITIAL = this.state.defaultUser;
    this.state.rememberedFileHandle = await idbGet("default_file_handle", null, false);

    if (navigator.storage && navigator.storage.persist) {
      try {
        const already = await navigator.storage.persisted();
        this.state.isPersisted = already || (await navigator.storage.persist());
      } catch {}
    }

    this.bindEvents();
    await this.tryLoadDefaultServerCatalog();
    await this.consumeUrlHashPayload();
    if (this.state.defaultUser && this.state.packages[this.state.defaultUser]) {
      this.state.activeUserTab = this.state.defaultUser;
    }
    this.ensureValidUserTab();
    this.render();
  }

  /** Users sorted with the default initial first, then alphabetical. */
  sortedUsers() {
    const def = this.state.defaultUser;
    return Object.keys(this.state.packages).sort((a, b) => {
      if (a === def) return -1;
      if (b === def) return 1;
      return a.localeCompare(b);
    });
  }

  async setDefaultUser(raw, silent = false) {
    const u = normalizeInitial(raw);
    if (!u) {
      if (!silent) this.toast(this.t("イニシャルは英数字で入力してください (例: AM)", "Enter an alphanumeric initial (e.g. AM)"));
      return false;
    }
    this.state.defaultUser = u;
    DEFAULT_USER_INITIAL = u;
    await idbSet("default_user", u);
    if (this.state.packages[u]) this.state.activeUserTab = u;
    this.render();
    if (!silent) this.toast(this.t(`規定イニシャルを ${u} に設定しました`, `Default initial set to ${u}`));
    return true;
  }

  async tryLoadDefaultServerCatalog() {
    // Automatically check default ./catalog.json if placed alongside the web app (or served by local preview)
    try {
      const res = await fetch("./catalog.json", { cache: "no-cache" });
      if (!res.ok) return;
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("json") && !res.url.endsWith(".json")) return;
      const data = unpackCatalogPayload(await res.json());
      if (data && data.packages && typeof data.packages === "object") {
        this.state.packages = { ...this.state.packages, ...data.packages };
        await this.saveVault();
      } else if (data && Array.isArray(data.items)) {
        const u = String(data.u || getFallbackUser()).trim().toUpperCase() || getFallbackUser();
        this.state.packages[u] = data;
        await this.saveVault();
      }
    } catch {}
  }

  ensureValidUserTab() {
    const users = Object.keys(this.state.packages).sort();
    if (this.state.activeUserTab !== "ALL" && !users.includes(this.state.activeUserTab)) {
      if (this.state.defaultUser && users.includes(this.state.defaultUser)) {
        this.state.activeUserTab = this.state.defaultUser;
      } else {
        this.state.activeUserTab = users.length === 1 ? users[0] : "ALL";
      }
    }
  }

  noteKey(user, item) {
    return `${String(user || "").toUpperCase()}::${String(item.id || item.n || "").trim()}`;
  }

  async saveVault() {
    await idbSet("packages", this.state.packages);
    await idbSet("notes", this.state.notes);
    await idbSet("chunks", this.state.chunks);
  }

  /* ----------------------------------------------------------------------- */
  /* QR Frame & URL Hash Parsing                                             */
  /* ----------------------------------------------------------------------- */
  parseFrameText(rawText) {
    const txt = String(rawText || "").trim();
    if (!txt) return null;

    const mUrl = txt.match(/#yf=(\d+)\/(\d+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)/);
    if (mUrl) {
      return { idx: Number(mUrl[1]), total: Number(mUrl[2]), sid: mUrl[3], chunk: mUrl[4] };
    }

    const mDirect = txt.match(/^YF1:(\d+)\/(\d+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/);
    if (mDirect) {
      return { idx: Number(mDirect[1]), total: Number(mDirect[2]), sid: mDirect[3], chunk: mDirect[4] };
    }

    const mBk = txt.match(/#bk=([A-Za-z0-9_-]+)/);
    if (mBk) {
      return { bookmarkB64: mBk[1] };
    }
    return null;
  }

  async consumeUrlHashPayload() {
    const hash = window.location.hash || "";
    if (!hash) return;
    if (hash.startsWith("#yf=")) {
      const ok = await this.ingestRawFrame(hash);
      if (ok) {
        history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    } else if (hash.startsWith("#bk=")) {
      try {
        const parsed = this.parseFrameText(hash);
        if (parsed && parsed.bookmarkB64) {
          const vaultObj = await inflateB64UrlToJson(parsed.bookmarkB64);
          if (vaultObj && vaultObj.packages) {
            this.state.packages = { ...this.state.packages, ...vaultObj.packages };
            this.state.notes = { ...(vaultObj.notes || {}), ...this.state.notes };
            await this.saveVault();
            this.toast(this.t("ブックマークURLからカタログを復元しました", "Restored catalog from bookmark URL"));
          }
        }
      } catch (e) {
        console.warn("Bookmark decode error:", e);
      }
    }
  }

  async ingestRawFrame(rawText) {
    const trimmed = String(rawText || "").trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const obj = unpackCatalogPayload(JSON.parse(trimmed));
        return await this.applyImportedObject(obj);
      } catch {}
    }

    const parsed = this.parseFrameText(trimmed);
    if (!parsed) {
      this.toast(this.t("対応していないQRデータ形式です", "Unrecognized QR format"));
      return false;
    }

    if (parsed.bookmarkB64) {
      const vaultObj = await inflateB64UrlToJson(parsed.bookmarkB64);
      return await this.applyImportedObject(vaultObj);
    }

    const { idx, total, sid, chunk } = parsed;
    if (!this.state.chunks[sid] || this.state.chunks[sid].total !== total) {
      this.state.chunks[sid] = { total, parts: {} };
    }
    this.state.chunks[sid].parts[idx] = chunk;
    await idbSet("chunks", this.state.chunks);

    const haveIndices = Object.keys(this.state.chunks[sid].parts).map(Number).sort((a, b) => a - b);
    const haveCount = haveIndices.length;
    this.updateScanProgressUi(haveCount, total, haveIndices);

    if (haveCount < total) {
      this.toast(this.t(`QR ${haveCount}/${total} 枚目を読み取りました。残りのQRを映してください`, `Scanned QR ${haveCount}/${total}. Show remaining QR.`));
      return false;
    }

    let fullB64 = "";
    for (let i = 1; i <= total; i++) {
      fullB64 += this.state.chunks[sid].parts[i] || "";
    }
    delete this.state.chunks[sid];
    await idbSet("chunks", this.state.chunks);

    try {
      const catalogObj = await inflateB64UrlToJson(fullB64);
      return await this.applyImportedObject(catalogObj);
    } catch (err) {
      this.toast(this.t(`展開エラー: ${err.message}`, `Decode failed: ${err.message}`));
      return false;
    }
  }

  async applyImportedObject(rawObj) {
    let obj = rawObj;
    if (Array.isArray(rawObj)) {
      obj = unpackCatalogPayload(rawObj);
    }
    if (!obj || typeof obj !== "object") return false;

    if (obj.packages && typeof obj.packages === "object") {
      this.state.packages = { ...this.state.packages, ...obj.packages };
      this.state.notes = { ...(obj.notes || {}), ...this.state.notes };
      await this.saveVault();
      this.ensureValidUserTab();
      this.closeModals();
      this.render();
      this.toast(this.t("カタログデータを保存しました（次回から自動で開きます）", "Saved catalog data (auto-loads on next visit)"));
      return true;
    }

    if (Array.isArray(obj.items)) {
      const u = String(obj.u || getFallbackUser()).trim().toUpperCase() || getFallbackUser();
      // Full snapshot per user: this user's tab is replaced entirely; other users' tabs are untouched.
      this.state.packages[u] = {
        yf: 1,
        u,
        ts: obj.ts || new Date().toISOString().slice(0, 16).replace("T", " "),
        items: obj.items,
      };
      this.state.activeUserTab = u;
      await this.saveVault();
      if (!this.state.defaultUser) {
        // First import on this device: adopt its owner as the default initial.
        await this.setDefaultUser(u, true);
      }
      this.closeModals();
      this.render();
      this.toast(this.t(`${u} のカタログ (${obj.items.length} 件) を端末に保存しました`, `Saved ${u} catalog (${obj.items.length} items)`));
      return true;
    }

    this.toast(this.t("有効なカタログデータが見つかりません", "Invalid catalog JSON"));
    return false;
  }

  updateScanProgressUi(have, total, haveIndices = []) {
    const box = document.getElementById("scan-progress-box");
    if (!box) return;
    if (total <= 1 || have >= total) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const marks = Array.from({ length: total }, (_, k) =>
      haveIndices.includes(k + 1) ? `[#${k + 1} OK]` : `[#${k + 1} 未]`
    ).join(" ");
    box.textContent = this.t(
      `分割QR 読み取り中 (${have}/${total}): ${marks}`,
      `Multi-QR progress (${have}/${total}): ${marks}`
    );
  }

  /* ----------------------------------------------------------------------- */
  /* Universal QR Scanner (BarcodeDetector + Pure-JS jsQR + Image Decode)    */
  /* ----------------------------------------------------------------------- */
  async getNativeQrDetector() {
    if (!("BarcodeDetector" in window)) return null;
    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === "function") {
        const fmts = await window.BarcodeDetector.getSupportedFormats();
        if (!fmts.includes("qr_code")) return null;
      }
      return new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch {
      return null;
    }
  }

  getScanCanvas(w, h) {
    if (!this._scanCanvas) {
      this._scanCanvas = document.createElement("canvas");
      this._scanCtx = this._scanCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (this._scanCanvas.width !== w || this._scanCanvas.height !== h) {
      this._scanCanvas.width = w;
      this._scanCanvas.height = h;
    }
    return { canvas: this._scanCanvas, ctx: this._scanCtx };
  }

  async startCameraScan() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.setCameraStatus(
        this.t(
          "この環境ではライブカメラAPIが制限されています。下の「写真・カメラ画像からQRを読み取る」をお使いください。",
          "Live camera API is restricted here. Use 'Scan QR from photo / camera image' below."
        )
      );
      return;
    }

    this.setCameraStatus(this.t("カメラとQRデコーダーを準備しています...", "Starting camera & QR decoder..."));
    const nativeDetector = await this.getNativeQrDetector();
    const jsQrFn = await ensureJsQrLoaded();

    if (!nativeDetector && !jsQrFn) {
      this.setCameraStatus(
        this.t(
          "QRデコーダーの読み込みに失敗しました。通信状況を確認してページを再読み込みしてください。",
          "Could not load QR decoder. Check network connection and reload."
        )
      );
      return;
    }

    try {
      this.stopCameraScan();
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
      } catch {
        // Fallback for webcams or strict iOS/desktop constraints
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }

      this.state.cameraStream = stream;
      const video = document.getElementById("qr-video");
      const box = document.getElementById("camera-box");
      if (video && box) {
        box.hidden = false;
        video.setAttribute("playsinline", "true");
        video.setAttribute("autoplay", "true");
        video.muted = true;
        video.srcObject = stream;
        await video.play();
      }

      this.setCameraStatus(
        this.t(
          "PC画面のQRコードを枠内に映してください（自動認識します）",
          "Point your camera at the QR code on your PC screen"
        )
      );

      this.state.scanLoopActive = true;
      let lastSeen = "";
      let frameToggle = 0;

      const tick = async () => {
        if (!this.state.scanLoopActive || !video) return;
        let foundText = "";

        try {
          if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
            if (nativeDetector) {
              try {
                const codes = await nativeDetector.detect(video);
                if (codes && codes.length > 0 && codes[0].rawValue) {
                  foundText = codes[0].rawValue;
                }
              } catch {}
            }

            if (!foundText && jsQrFn) {
              frameToggle = (frameToggle + 1) % 2;
              const maxDim = frameToggle === 0 ? 760 : 1120;
              const vw = video.videoWidth;
              const vh = video.videoHeight;
              const scale = Math.min(1, maxDim / Math.max(vw, vh));
              const cw = Math.max(120, Math.round(vw * scale));
              const ch = Math.max(120, Math.round(vh * scale));
              const { ctx } = this.getScanCanvas(cw, ch);
              ctx.drawImage(video, 0, 0, cw, ch);
              const imgData = ctx.getImageData(0, 0, cw, ch);
              const code = jsQrFn(imgData.data, cw, ch, { inversionAttempts: "dontInvert" });
              if (code && code.data) {
                foundText = code.data;
              }
            }

            if (foundText && foundText !== lastSeen) {
              lastSeen = foundText;
              const finished = await this.ingestRawFrame(foundText);
              if (finished) return;
            }
          }
        } catch {}

        if (this.state.scanLoopActive) {
          setTimeout(() => requestAnimationFrame(tick), 65);
        }
      };

      requestAnimationFrame(tick);
    } catch (err) {
      this.setCameraStatus(
        this.t(
          `カメラを起動できませんでした (${err.name || err.message})。ブラウザのカメラ権限を許可するか、下の「写真・カメラ画像からQRを読み取る」をお使いください。`,
          `Could not open camera (${err.name || err.message}). Allow camera permission or use 'Scan QR from photo' below.`
        )
      );
    }
  }

  async decodeQrFromImageFile(file) {
    if (!file) return;
    this.setCameraStatus(this.t("画像からQRコードを解析しています...", "Decoding QR code from image..."));
    const nativeDetector = await this.getNativeQrDetector();
    const jsQrFn = await ensureJsQrLoaded();

    try {
      const bitmap = await createImageBitmap(file);
      if (nativeDetector) {
        try {
          const codes = await nativeDetector.detect(bitmap);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            this.setCameraStatus("", false);
            await this.ingestRawFrame(codes[0].rawValue);
            return;
          }
        } catch {}
      }

      if (jsQrFn) {
        for (const maxDim of [1400, 900, 1800]) {
          const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
          const cw = Math.max(64, Math.round(bitmap.width * scale));
          const ch = Math.max(64, Math.round(bitmap.height * scale));
          const { ctx } = this.getScanCanvas(cw, ch);
          ctx.drawImage(bitmap, 0, 0, cw, ch);
          const imgData = ctx.getImageData(0, 0, cw, ch);
          const code = jsQrFn(imgData.data, cw, ch, { inversionAttempts: "attemptBoth" });
          if (code && code.data) {
            this.setCameraStatus("", false);
            await this.ingestRawFrame(code.data);
            return;
          }
        }
      }

      this.setCameraStatus(
        this.t(
          "画像内にQRコードが見つかりませんでした。QRコード全体がはっきり写るように撮影してください。",
          "No QR code detected in the image. Make sure the entire QR code is clearly visible."
        )
      );
    } catch (err) {
      this.setCameraStatus(this.t(`画像解析エラー: ${err.message}`, `Image decode error: ${err.message}`));
    }
  }

  stopCameraScan() {
    this.state.scanLoopActive = false;
    if (this.state.cameraStream) {
      this.state.cameraStream.getTracks().forEach((t) => t.stop());
      this.state.cameraStream = null;
    }
    const box = document.getElementById("camera-box");
    if (box) box.hidden = true;
  }

  closeModals() {
    this.stopCameraScan();
    this.setCameraStatus("", false);
    document.getElementById("modal-scan")?.setAttribute("hidden", "");
    document.getElementById("modal-storage")?.setAttribute("hidden", "");
  }

  /* ----------------------------------------------------------------------- */
  /* Remembered Default File Handle & Backup (.json)                         */
  /* ----------------------------------------------------------------------- */
  async pickAndRememberJsonFile() {
    if (window.showOpenFilePicker) {
      try {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: "YeastFactory Catalog JSON", accept: { "application/json": [".json"] } }],
          multiple: false,
        });
        if (!handle) return;
        this.state.rememberedFileHandle = handle;
        await idbSet("default_file_handle", handle, false);
        const file = await handle.getFile();
        const txt = await file.text();
        await this.applyImportedObject(JSON.parse(txt));
        return;
      } catch (e) {
        if (e && e.name === "AbortError") return;
      }
    }
    document.getElementById("inp-import-json")?.click();
  }

  async reloadFromRememberedFile() {
    const handle = this.state.rememberedFileHandle;
    if (!handle) return this.pickAndRememberJsonFile();
    try {
      if (handle.queryPermission) {
        const perm = await handle.queryPermission({ mode: "read" });
        if (perm !== "granted" && handle.requestPermission) {
          const req = await handle.requestPermission({ mode: "read" });
          if (req !== "granted") return;
        }
      }
      const file = await handle.getFile();
      const txt = await file.text();
      await this.applyImportedObject(JSON.parse(txt));
    } catch {
      this.pickAndRememberJsonFile();
    }
  }

  async exportFullBackupFile() {
    const payload = {
      yf_backup: 1,
      exported_at: new Date().toISOString(),
      packages: this.state.packages,
      notes: this.state.notes,
    };
    const jsonStr = JSON.stringify(payload, null, 2);
    const filename = `YeastFactory_Catalog_Backup.json`;

    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: "JSON Backup", accept: { "application/json": [".json"] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(jsonStr);
        await writable.close();
        this.state.rememberedFileHandle = handle;
        await idbSet("default_file_handle", handle, false);
        this.toast(this.t("バックアップ (.json) を保存しました", "Saved backup file (.json)"));
        return;
      } catch (e) {
        if (e && e.name === "AbortError") return;
      }
    }

    const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    this.toast(this.t("バックアップ (.json) を保存しました", "Downloaded backup (.json)"));
  }

  async updateBookmarkUrl() {
    if (Object.keys(this.state.packages).length === 0) {
      this.toast(this.t("保存されているカタログがありません", "No catalog data to embed"));
      return;
    }
    try {
      const b64 = await deflateJsonToB64Url({
        packages: this.state.packages,
        notes: this.state.notes,
      });
      history.replaceState(null, "", `#bk=${b64}`);
      this.toast(
        this.t(
          "URLにデータを反映しました。このままブラウザのブックマークに追加してください",
          "Embedded data in URL. Bookmark this page now."
        )
      );
    } catch (err) {
      this.toast(err.message || "Compression error");
    }
  }

  /* ----------------------------------------------------------------------- */
  /* UI Rendering                                                            */
  /* ----------------------------------------------------------------------- */
  collectVisibleItems() {
    const users = this.sortedUsers();
    const activeTab = this.state.activeUserTab;
    const lvFlt = this.state.activeLevelFilter;
    const q = this.state.query.trim().toLowerCase();

    const list = [];
    for (const u of users) {
      if (activeTab !== "ALL" && activeTab !== u) continue;
      const pkg = this.state.packages[u];
      for (const it of pkg?.items || []) {
        if (lvFlt === "VERIFIED" && it.st !== "V") continue;
        if (lvFlt === "DESIGNED" && it.st !== "D") continue;
        if (!["ALL", "VERIFIED", "DESIGNED"].includes(lvFlt) && String(it.lv || "").toUpperCase() !== lvFlt) {
          continue;
        }
        const nKey = this.noteKey(u, it);
        const memo = this.state.notes[nKey] || "";
        if (q) {
          const hay = [
            it.id,
            it.n,
            it.lv,
            it.sb,
            memo,
            ...(it.p || []).map((p) => `${p.id} ${p.r || ""}`),
            ...(it.c || []),
            ...(it.sp || []).map((s) => `${s.id} ${s.n || ""}`),
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) continue;
        }
        list.push({ user: u, item: it, noteKey: nKey, memo });
      }
    }
    return list;
  }

  render() {
    const ja = this.state.lang === "JA";
    document.documentElement.lang = ja ? "ja" : "en";

    const btnLang = document.getElementById("btn-lang");
    if (btnLang) btnLang.textContent = ja ? "EN" : "日本語";
    const scanSpan = document.querySelector('[data-i18n="scan"]');
    if (scanSpan) scanSpan.textContent = ja ? "QR読込" : "Scan QR";
    const searchInp = document.getElementById("inp-search");
    if (searchInp) {
      const exId = `p${this.state.defaultUser || "AM"}001`;
      searchInp.placeholder = ja
        ? `ID (${exId})・遺伝子名・プライマーIDで検索`
        : `Search by ID (${exId}), gene, or primer ID`;
      if (searchInp.value !== this.state.query) searchInp.value = this.state.query;
    }
    const clrBtn = document.getElementById("btn-clear-search");
    if (clrBtn) clrBtn.hidden = !this.state.query;

    document.getElementById("scan-modal-title").textContent = ja ? "カタログの読み込み" : "Import catalog";
    document.getElementById("scan-help-text").textContent = ja
      ? "一度読み込むとアプリ内の規定データとして自動保存され、次回からは開くだけでそのまま表示されます。"
      : "Once imported, your catalog is saved automatically as the app's default data for instant offline access.";
    document.getElementById("btn-start-camera").textContent = ja ? "カメラでQRをスキャン" : "Scan QR with camera";
    const lblScanImg = document.getElementById("lbl-scan-image");
    if (lblScanImg) {
      lblScanImg.textContent = ja ? "写真・カメラ画像からQRを読み取る" : "Scan QR from photo / camera image";
    }
    const btnPickJson = document.getElementById("btn-pick-json");
    if (btnPickJson) {
      btnPickJson.textContent = ja ? "カタログファイル (.json) を選択" : "Select catalog file (.json)";
    }
    const btnRem = document.getElementById("btn-reload-remembered");
    if (btnRem) {
      btnRem.hidden = !this.state.rememberedFileHandle;
      if (this.state.rememberedFileHandle) {
        const fname = this.state.rememberedFileHandle.name || "catalog.json";
        btnRem.textContent = ja
          ? `規定ファイル (${fname}) から再読込`
          : `Reload from default file (${fname})`;
      }
    }

    document.getElementById("manual-paste-summary").textContent = ja
      ? "QR文字列・URLを直接貼り付ける場合"
      : "Paste QR text or URL manually";
    document.getElementById("btn-apply-paste").textContent = ja ? "テキストから取り込む" : "Import pasted text";

    document.getElementById("storage-modal-title").textContent = ja ? "データ管理・バックアップ" : "Data & backup";
    document.getElementById("file-bk-title").textContent = ja
      ? "1. バックアップ (.json) の書き出し・復元"
      : "1. Export or restore backup (.json)";
    document.getElementById("file-bk-desc").textContent = ja
      ? "通常はアプリ内の規定ストレージ (IndexedDB) から自動読込されます。機種変更時などの控えとして .json に書き出せます。"
      : "Your catalog loads automatically from IndexedDB on every visit. Export a .json file anytime as an extra backup.";
    document.getElementById("btn-export-backup").textContent = ja ? "ファイルに書き出す (.json)" : "Export file (.json)";
    document.getElementById("lbl-restore-file").textContent = ja ? "ファイルから復元" : "Restore from file";
    document.getElementById("bm-bk-title").textContent = ja
      ? "2. ブックマークURLにデータを埋め込む"
      : "2. Embed data in bookmark URL";
    document.getElementById("bm-bk-desc").textContent = ja
      ? "現在のデータをURL末尾 (#bk=...) に反映してブックマーク保存することもできます。"
      : "Writes your current catalog into the URL hash (#bk=...) so you can bookmark it.";
    document.getElementById("btn-make-bookmark-url").textContent = ja
      ? "ブックマーク用URLをアドレスバーに反映"
      : "Update URL for bookmarking";
    document.getElementById("tabs-mgr-title").textContent = ja ? "3. 保存済みユーザータブの管理" : "3. Manage saved user tabs";
    document.getElementById("def-user-title").textContent = ja ? "自分のイニシャル（規定）" : "My initial (default)";
    document.getElementById("def-user-desc").textContent = ja
      ? "起動時に開くタブ・先頭に並ぶタブになります。QR にイニシャル情報が無い場合もこのイニシャルとして取り込みます。"
      : "This tab opens first on launch and is listed first. Also used as owner when a QR has no initial.";
    document.getElementById("btn-save-default-user").textContent = ja ? "保存" : "Save";
    const defInp = document.getElementById("inp-default-user");
    if (defInp && document.activeElement !== defInp) defInp.value = this.state.defaultUser;
    const dl = document.getElementById("dl-users");
    if (dl) dl.innerHTML = Object.keys(this.state.packages).sort().map((u) => `<option value="${esc(u)}"></option>`).join("");

    const persistBox = document.getElementById("persist-status-box");
    if (persistBox) {
      persistBox.textContent = this.state.isPersisted
        ? (ja ? "規定ストレージ (IndexedDB 永続保存): 有効 — 次回アクセス時も自動で開きます" : "Default storage (IndexedDB Persist): Active — loads automatically on open")
        : (ja ? "規定ストレージ (ブラウザ内自動保存): 有効 — ホーム画面に追加するとより強固に保持されます" : "Default storage (IndexedDB): Active — Add to Home Screen for durable persistence");
    }

    // 1. Horizontal User Tabs
    const users = this.sortedUsers();
    const totalAll = users.reduce((acc, u) => acc + ((this.state.packages[u]?.items || []).length), 0);
    const tabsBar = document.getElementById("user-tabs-bar");
    if (tabsBar) {
      if (users.length === 0) {
        tabsBar.innerHTML = "";
      } else {
        const allTab = `<button class="m-tab-btn ${this.state.activeUserTab === "ALL" ? "active" : ""}" data-utab="ALL" type="button">${ja ? "すべて" : "All"} <span class="m-tab-count">${totalAll}</span></button>`;
        const uTabs = users
          .map((u) => {
            const cnt = (this.state.packages[u]?.items || []).length;
            const star = u === this.state.defaultUser ? "★ " : "";
            return `<button class="m-tab-btn ${this.state.activeUserTab === u ? "active" : ""}" data-utab="${esc(u)}" type="button">${star}${esc(u)} <span class="m-tab-count">${cnt}</span></button>`;
          })
          .join("");
        tabsBar.innerHTML = (users.length > 1 ? allTab : "") + uTabs;
      }
    }

    // 2. Level / Status Filter Chips
    const chipDefs = [
      { key: "ALL", label: ja ? "すべて" : "All" },
      { key: "VERIFIED", label: "Verified" },
      { key: "DESIGNED", label: "Designed" },
      { key: "L0", label: "L0" },
      { key: "L1T", label: "L1 TU" },
      { key: "L1C", label: "L1C" },
      { key: "L2M", label: "L2 Multi" },
      { key: "L2C", label: "L2C" },
      { key: "MYT", label: "MYT" },
    ];
    const chipsBar = document.getElementById("level-chips-bar");
    if (chipsBar) {
      chipsBar.innerHTML = chipDefs
        .map((c) => `<button class="m-chip ${this.state.activeLevelFilter === c.key ? "active" : ""}" data-lf="${c.key}" type="button">${esc(c.label)}</button>`)
        .join("");
    }

    // 3. Saved Users Management List in Storage Sheet
    const mgrList = document.getElementById("saved-users-list");
    if (mgrList) {
      mgrList.innerHTML = users.length
        ? users
            .map((u) => {
              const pkg = this.state.packages[u];
              const isDef = u === this.state.defaultUser;
              return `<div class="m-user-manage-row">
                <div><strong>${isDef ? "★ " : ""}${esc(u)}</strong> · ${(pkg?.items || []).length} ${ja ? "件" : "items"} <span style="font-size:11.5px;color:var(--text-muted);">(${esc(pkg?.ts || "")})</span></div>
                <div style="display:flex;gap:6px;">
                  ${isDef ? "" : `<button class="m-btn-outlined m-btn-compact" data-set-default="${esc(u)}" type="button">${ja ? "規定にする" : "Set default"}</button>`}
                  <button class="m-btn-danger m-btn-compact btn-del-utab" data-del-user="${esc(u)}" type="button">${ja ? "削除" : "Remove"}</button>
                </div>
              </div>`;
            })
            .join("")
        : `<div class="m-sub" style="margin:0;">${ja ? "保存されたタブはありません" : "No user tabs saved"}</div>`;
    }

    // 4. Main Cards List
    const main = document.getElementById("catalog-list");
    if (!main) return;

    if (users.length === 0) {
      main.innerHTML = `
        <div class="m-empty">
          <h3>${ja ? "カタログデータがまだありません" : "No catalog data yet"}</h3>
          <p>${ja ? "PCの YeastFactory 右上「スマホ同期」の QR コードを 1 回読み込むだけで、このアプリ内の規定データとして保存され次回から自動で開きます。" : "Scan the Mobile QR code from YeastFactory on your PC once — it stays saved in this app automatically."}</p>
          <button id="btn-empty-scan" class="m-btn-primary" type="button">${ja ? "QRコード / ファイルを読み込む" : "Scan QR or import file"}</button>
        </div>
      `;
      document.getElementById("btn-empty-scan")?.addEventListener("click", () => {
        document.getElementById("modal-scan")?.removeAttribute("hidden");
      });
      return;
    }

    const visible = this.collectVisibleItems();
    if (visible.length === 0) {
      main.innerHTML = `
        <div class="m-empty">
          <h3>${ja ? "一致するプラスミドがありません" : "No matching plasmids"}</h3>
          <p>${ja ? "検索ワードやフィルタ条件を変更してください。" : "Try clearing your search or filter chips."}</p>
        </div>
      `;
      return;
    }

    main.innerHTML = visible
      .map(({ user, item, noteKey, memo }) => {
        const hasId = Boolean(item.id);
        const badgeCls = !hasId ? "designed" : (this.state.activeUserTab === "ALL" && users.length > 1 ? "other-user" : "");
        const idLabel = hasId ? item.id : (ja ? "未採番 (Designed)" : "Designed");
        const lvText = item.sb ? `${item.lv} · ${item.sb}` : item.lv;

        const primersHtml =
          item.p && item.p.length > 0
            ? `<div class="m-sec">
                <div class="m-sec-label">${ja ? "作成用プライマー" : "Creation primers"} (${item.p.length})</div>
                <div class="m-primer-grid">
                  ${item.p
                    .map(
                      (p) => `<div class="m-primer-row">
                        <div style="display:flex;align-items:center;gap:6px;">
                          <span class="m-primer-id">${esc(p.id || "—")}</span>
                          <span class="m-primer-dir ${p.d === "Rev" ? "rev" : ""}">${esc(p.d || "Fwd")}</span>
                          ${p.r ? `<span style="font-size:11.5px;color:var(--text-muted);">${esc(p.r)}</span>` : ""}
                        </div>
                        <span class="m-primer-meta">${p.tm ? `Tm ${p.tm}°C` : ""}</span>
                      </div>`
                    )
                    .join("")}
                </div>
              </div>`
            : "";

        const compsHtml =
          item.c && item.c.length > 0
            ? `<div class="m-sec">
                <div class="m-sec-label">${ja ? "構成パーツ（タップで検索）" : "Assembly components (tap to jump)"}</div>
                <div class="m-comp-chips">
                  ${item.c
                    .map((c) => {
                      const cleanTarget = String(c).includes(":") ? String(c).split(":", 2)[1] : String(c);
                      return `<button type="button" class="m-comp-chip" data-jump="${esc(cleanTarget)}">${esc(c)}</button>`;
                    })
                    .join("")}
                </div>
              </div>`
            : "";

        const seqHtml =
          item.sp && item.sp.length > 0
            ? `<div class="m-sec">
                <div class="m-sec-label">${ja ? "確認用シーケンスプライマー" : "Sequencing primers"}</div>
                <div class="m-comp-chips">
                  ${item.sp
                    .map((s) => `<span class="m-level-pill mono">${esc(s.id)}${s.n ? ` (${esc(s.n)})` : ""}${s.tm ? ` · ${s.tm}°C` : ""}</span>`)
                    .join("")}
                </div>
              </div>`
            : "";

        const isFocused = this.state.focusKey && (item.id === this.state.focusKey || item.n === this.state.focusKey);
        const expKey = `${user}::${item.id || item.n}`;
        if (isFocused) this.state.expanded.add(expKey);
        const isOpen = this.state.expanded.has(expKey);
        const noPrimerHtml = primersHtml
          ? ""
          : `<div class="m-sec"><div class="m-sub" style="margin:0;">${ja ? "作成用プライマー情報はありません" : "No creation primers"}</div></div>`;
        const metaBits = [lvText, item.bp ? `${Number(item.bp).toLocaleString()} bp` : "", user].filter(Boolean);

        return `
          <details class="m-card ${isFocused ? "flash-focus" : ""}" data-card-key="${esc(item.id || item.n)}" data-exp-key="${esc(expKey)}" ${isOpen ? "open" : ""}>
            <summary class="m-card-summary">
              <span class="m-id-badge ${badgeCls}">${esc(idLabel)}</span>
              <span class="m-gene-name">${esc(item.n)}</span>
              <svg class="m-chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
            </summary>
            <div class="m-card-body">
              <div class="m-meta-row">${metaBits.map((m) => `<span class="m-level-pill">${esc(m)}</span>`).join("")}</div>
              ${primersHtml || noPrimerHtml}
              ${compsHtml}
              ${seqHtml}
              <div class="m-note-row">
                <input class="m-note-inp" data-note-key="${esc(noteKey)}" value="${esc(memo)}" placeholder="${ja ? "保管メモを追記 (例: Box 2 - A5)" : "Add storage note (e.g., Box 2 - A5)"}" />
              </div>
            </div>
          </details>
        `;
      })
      .join("");
  }

  /* ----------------------------------------------------------------------- */
  /* Event Delegation                                                        */
  /* ----------------------------------------------------------------------- */
  bindEvents() {
    window.addEventListener("hashchange", () => this.consumeUrlHashPayload());

    // Remember open/closed state of collapsible cards across re-renders (toggle doesn't bubble → capture)
    document.addEventListener(
      "toggle",
      (e) => {
        const d = e.target;
        if (!(d instanceof HTMLDetailsElement)) return;
        const k = d.getAttribute("data-exp-key");
        if (!k) return;
        if (d.open) this.state.expanded.add(k);
        else this.state.expanded.delete(k);
      },
      true
    );

    const saveDefaultUser = () => {
      const inp = document.getElementById("inp-default-user");
      if (!inp) return;
      inp.blur();
      this.setDefaultUser(inp.value);
    };
    document.getElementById("btn-save-default-user")?.addEventListener("click", saveDefaultUser);
    document.getElementById("inp-default-user")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveDefaultUser();
      }
    });

    document.getElementById("btn-lang")?.addEventListener("click", async () => {
      this.state.lang = this.state.lang === "JA" ? "EN" : "JA";
      await idbSet("lang", this.state.lang);
      this.render();
    });

    document.getElementById("btn-scan-open")?.addEventListener("click", () => {
      this.render();
      document.getElementById("modal-scan")?.removeAttribute("hidden");
    });
    document.getElementById("btn-scan-close")?.addEventListener("click", () => this.closeModals());

    document.getElementById("btn-storage-open")?.addEventListener("click", () => {
      this.render();
      document.getElementById("modal-storage")?.removeAttribute("hidden");
    });
    document.getElementById("btn-storage-close")?.addEventListener("click", () => this.closeModals());

    document.getElementById("btn-start-camera")?.addEventListener("click", () => this.startCameraScan());
    document.getElementById("inp-qr-image")?.addEventListener("change", (e) => {
      this.decodeQrFromImageFile(e.target.files?.[0]);
      e.target.value = "";
    });

    document.getElementById("btn-pick-json")?.addEventListener("click", () => this.pickAndRememberJsonFile());
    document.getElementById("btn-reload-remembered")?.addEventListener("click", () => this.reloadFromRememberedFile());

    const handleJsonFileInput = async (file) => {
      if (!file) return;
      try {
        const txt = await file.text();
        await this.applyImportedObject(JSON.parse(txt));
      } catch (err) {
        this.toast(this.t(`ファイル読込エラー: ${err.message}`, `File error: ${err.message}`));
      }
    };
    document.getElementById("inp-import-json")?.addEventListener("change", (e) => {
      handleJsonFileInput(e.target.files?.[0]);
      e.target.value = "";
    });
    document.getElementById("inp-restore-json")?.addEventListener("change", (e) => {
      handleJsonFileInput(e.target.files?.[0]);
      e.target.value = "";
    });

    document.getElementById("btn-apply-paste")?.addEventListener("click", async () => {
      const inp = document.getElementById("inp-paste-frame");
      if (!inp || !inp.value.trim()) return;
      const ok = await this.ingestRawFrame(inp.value.trim());
      if (ok) inp.value = "";
    });

    document.getElementById("btn-export-backup")?.addEventListener("click", () => this.exportFullBackupFile());
    document.getElementById("btn-make-bookmark-url")?.addEventListener("click", () => this.updateBookmarkUrl());

    const sInp = document.getElementById("inp-search");
    sInp?.addEventListener("input", () => {
      this.state.query = sInp.value;
      this.state.focusKey = "";
      this.render();
    });
    document.getElementById("btn-clear-search")?.addEventListener("click", () => {
      this.state.query = "";
      this.state.focusKey = "";
      this.render();
      sInp?.focus();
    });

    document.addEventListener("click", async (e) => {
      const utab = e.target.closest("[data-utab]");
      if (utab) {
        this.state.activeUserTab = utab.getAttribute("data-utab") || "ALL";
        this.render();
        return;
      }

      const lf = e.target.closest("[data-lf]");
      if (lf) {
        this.state.activeLevelFilter = lf.getAttribute("data-lf") || "ALL";
        this.render();
        return;
      }

      const jump = e.target.closest("[data-jump]");
      if (jump) {
        const target = jump.getAttribute("data-jump") || "";
        this.state.activeUserTab = "ALL";
        this.state.activeLevelFilter = "ALL";
        this.state.query = target;
        this.state.focusKey = target;
        this.render();
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      const setDefBtn = e.target.closest("[data-set-default]");
      if (setDefBtn) {
        await this.setDefaultUser(setDefBtn.getAttribute("data-set-default"));
        return;
      }

      const delBtn = e.target.closest(".btn-del-utab");
      if (delBtn) {
        const u = delBtn.getAttribute("data-del-user");
        if (!u) return;
        const ok = window.confirm(
          this.t(`ユーザー「${u}」のタブをこの端末から削除しますか？`, `Remove '${u}' catalog tab from this device?`)
        );
        if (!ok) return;
        delete this.state.packages[u];
        await this.saveVault();
        this.ensureValidUserTab();
        this.render();
        this.toast(this.t(`${u} のタブを削除しました`, `Removed ${u} tab`));
      }
    });

    document.addEventListener("change", async (e) => {
      const noteInp = e.target.closest("[data-note-key]");
      if (!noteInp) return;
      const key = noteInp.getAttribute("data-note-key");
      const val = noteInp.value.trim();
      if (val) this.state.notes[key] = val;
      else delete this.state.notes[key];
      await idbSet("notes", this.state.notes);
    });
  }
}

window.addEventListener("DOMContentLoaded", () => {
  const app = new YeastFactoryMobileApp();
  app.init();
});
