/**
 * YeastFactory Mobile Catalog PWA (Zero-Data Public Client)
 * - Stores user catalog packages locally in IndexedDB (+ localStorage mirror)
 * - Requests durable OS storage via navigator.storage.persist()
 * - Supports OS File App (.json) backup/restore & Data-Embedded Bookmark URLs (#bk=...)
 * - Strictly sequence-free: displays Plasmid IDs, Gene Names, Primer IDs/Tm, Components, and Local Notes
 */

const DB_NAME = "yf_mobile_vault_v1";
const DB_VERSION = 1;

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

async function idbGet(key, fallback = null) {
  try {
    const db = await openVaultDb();
    return await new Promise((resolve) => {
      const tx = db.transaction("kv", "readonly");
      const req = tx.objectStore("kv").get(key);
      req.onsuccess = () => resolve(req.result !== undefined ? req.result : fallback);
      req.onerror = () => resolve(fallback);
    });
  } catch {
    try {
      const raw = localStorage.getItem(`yf_${key}`);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
}

async function idbSet(key, value) {
  try {
    localStorage.setItem(`yf_${key}`, JSON.stringify(value));
  } catch {}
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
/* Base64url + Raw DEFLATE Compression / Decompression                       */
/* ------------------------------------------------------------------------- */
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
  return JSON.parse(text);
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
      activeLevelFilter: "ALL",
      query: "",
      isPersisted: false,
      cameraStream: null,
      scanLoopActive: false,
      focusKey: "",
    };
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
    }, 3200);
  }

  async init() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    this.state.lang = (await idbGet("lang", "JA")) || "JA";
    this.state.packages = (await idbGet("packages", {})) || {};
    this.state.notes = (await idbGet("notes", {})) || {};
    this.state.chunks = (await idbGet("chunks", {})) || {};

    if (navigator.storage && navigator.storage.persist) {
      try {
        const already = await navigator.storage.persisted();
        this.state.isPersisted = already || (await navigator.storage.persist());
      } catch {}
    }

    this.bindEvents();
    await this.consumeUrlHashPayload();
    this.ensureValidUserTab();
    this.render();
  }

  ensureValidUserTab() {
    const users = Object.keys(this.state.packages).sort();
    if (this.state.activeUserTab !== "ALL" && !users.includes(this.state.activeUserTab)) {
      this.state.activeUserTab = users.length === 1 ? users[0] : "ALL";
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

    // 1. URL hash format: https://.../#yf=1/2/sid/chunk  OR  #yf=1/2/sid/chunk
    const mUrl = txt.match(/#yf=(\d+)\/(\d+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)/);
    if (mUrl) {
      return { idx: Number(mUrl[1]), total: Number(mUrl[2]), sid: mUrl[3], chunk: mUrl[4] };
    }

    // 2. Direct compact format: YF1:1/2:sid:chunk
    const mDirect = txt.match(/^YF1:(\d+)\/(\d+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/);
    if (mDirect) {
      return { idx: Number(mDirect[1]), total: Number(mDirect[2]), sid: mDirect[3], chunk: mDirect[4] };
    }

    // 3. Bookmark full vault format: #bk=...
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
    // Direct JSON paste fallback
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed);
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

    const haveCount = Object.keys(this.state.chunks[sid].parts).length;
    this.updateScanProgressUi(haveCount, total);

    if (haveCount < total) {
      this.toast(this.t(`QR ${haveCount}/${total} 枚目を読み取りました。次のQRをかざしてください`, `Scanned QR ${haveCount}/${total}. Show the next QR.`));
      return false;
    }

    // Reassemble all chunks 1..total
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

  async applyImportedObject(obj) {
    if (!obj || typeof obj !== "object") return false;

    // Full multi-user backup file ({ yf_backup: 1, packages: {...}, notes: {...} })
    if (obj.packages && typeof obj.packages === "object") {
      this.state.packages = { ...this.state.packages, ...obj.packages };
      this.state.notes = { ...(obj.notes || {}), ...this.state.notes };
      await this.saveVault();
      this.ensureValidUserTab();
      this.closeModals();
      this.render();
      this.toast(this.t("バックアップデータを復元しました", "Restored backup file"));
      return true;
    }

    // Single user catalog package ({ yf: 1, u: "AM", items: [...] })
    if (Array.isArray(obj.items)) {
      const u = String(obj.u || "AM").trim().toUpperCase() || "AM";
      this.state.packages[u] = {
        yf: 1,
        u,
        ts: obj.ts || new Date().toISOString().slice(0, 16).replace("T", " "),
        items: obj.items,
      };
      this.state.activeUserTab = u;
      await this.saveVault();
      this.closeModals();
      document.getElementById("backup-nudge")?.removeAttribute("hidden");
      this.render();
      this.toast(this.t(`${u} のカタログを更新しました (${obj.items.length} 件)`, `Synced ${u} catalog (${obj.items.length} items)`));
      return true;
    }

    this.toast(this.t("有効なカタログデータが見つかりません", "Invalid catalog JSON"));
    return false;
  }

  updateScanProgressUi(have, total) {
    const box = document.getElementById("scan-progress-box");
    if (!box) return;
    if (total <= 1 || have >= total) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.textContent = this.t(
      `分割QR 読み取り中: ${have} / ${total} 枚完了（続けて残りのQRを映してください）`,
      `Multi-QR progress: ${have} / ${total} scanned (point at remaining QR codes)`
    );
  }

  /* ----------------------------------------------------------------------- */
  /* Camera QR Scanner (BarcodeDetector)                                     */
  /* ----------------------------------------------------------------------- */
  async startCameraScan() {
    if (!("BarcodeDetector" in window)) {
      this.toast(
        this.t(
          "このブラウザはアプリ内QR検出に非対応です。スマホの標準カメラでQRを読むか、.jsonファイルを選択してください。",
          "Use your phone's native Camera app on the QR code, or import the .json file."
        )
      );
      return;
    }
    try {
      this.stopCameraScan();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      this.state.cameraStream = stream;
      const video = document.getElementById("qr-video");
      const box = document.getElementById("camera-box");
      if (video && box) {
        box.hidden = false;
        video.srcObject = stream;
        await video.play();
      }
      const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      this.state.scanLoopActive = true;
      let lastSeen = "";

      const tick = async () => {
        if (!this.state.scanLoopActive || !video) return;
        try {
          if (video.readyState >= 2) {
            const codes = await detector.detect(video);
            for (const c of codes) {
              if (c.rawValue && c.rawValue !== lastSeen) {
                lastSeen = c.rawValue;
                const finished = await this.ingestRawFrame(c.rawValue);
                if (finished) return;
              }
            }
          }
        } catch {}
        if (this.state.scanLoopActive) {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    } catch (err) {
      this.toast(this.t(`カメラを起動できません: ${err.message}`, `Camera error: ${err.message}`));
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
    document.getElementById("modal-scan")?.setAttribute("hidden", "");
    document.getElementById("modal-storage")?.setAttribute("hidden", "");
  }

  /* ----------------------------------------------------------------------- */
  /* OS File Backup (.json) & Bookmark URL Persistence                       */
  /* ----------------------------------------------------------------------- */
  async exportFullBackupFile() {
    const payload = {
      yf_backup: 1,
      exported_at: new Date().toISOString(),
      packages: this.state.packages,
      notes: this.state.notes,
    };
    const jsonStr = JSON.stringify(payload, null, 2);
    const filename = `YeastFactory_Catalog_Backup.json`;

    // Prefer File System Access API where supported (Android/Desktop Chrome)
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: "JSON Backup", accept: { "application/json": [".json"] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(jsonStr);
        await writable.close();
        document.getElementById("backup-nudge")?.setAttribute("hidden", "");
        this.toast(this.t("端末ファイルに保存しました", "Saved backup file to device"));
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
    document.getElementById("backup-nudge")?.setAttribute("hidden", "");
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
    const users = Object.keys(this.state.packages).sort();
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

    // Static Chrome Translations
    const btnLang = document.getElementById("btn-lang");
    if (btnLang) btnLang.textContent = ja ? "EN" : "日本語";
    const scanSpan = document.querySelector('[data-i18n="scan"]');
    if (scanSpan) scanSpan.textContent = ja ? "QR読込" : "Scan QR";
    const searchInp = document.getElementById("inp-search");
    if (searchInp) {
      searchInp.placeholder = ja
        ? "ID (pAM001)・遺伝子名・プライマーIDで検索"
        : "Search by ID (pAM001), gene, or primer ID";
      if (searchInp.value !== this.state.query) searchInp.value = this.state.query;
    }
    const clrBtn = document.getElementById("btn-clear-search");
    if (clrBtn) clrBtn.hidden = !this.state.query;

    document.getElementById("backup-nudge-text").textContent = ja
      ? "カタログを更新しました。キャッシュ消去対策として端末ファイルにも保存できます。"
      : "Catalog updated. Save a .json copy to your device Files to protect against cache clearing.";
    document.getElementById("btn-nudge-save").textContent = ja ? "ファイルに保存" : "Save to Files";
    document.getElementById("btn-nudge-dismiss").textContent = ja ? "閉じる" : "Dismiss";

    document.getElementById("scan-modal-title").textContent = ja ? "カタログの読み込み" : "Import catalog";
    document.getElementById("scan-help-text").textContent = ja
      ? "PC画面の「スマホ同期 (QR)」を読み取るか、カタログ (.json) ファイルを選択してください。"
      : "Scan the QR code from YeastFactory on your PC, or select a catalog (.json) file.";
    document.getElementById("btn-start-camera").textContent = ja ? "カメラでQRをスキャン" : "Scan QR with camera";
    document.querySelector("#inp-import-json")?.previousElementSibling &&
      (document.querySelector("#inp-import-json").previousElementSibling.textContent = ja
        ? "ファイル (.json) から読み込む"
        : "Import from file (.json)");
    document.getElementById("manual-paste-summary").textContent = ja
      ? "QR文字列・URLを直接貼り付ける場合"
      : "Paste QR text or URL manually";
    document.getElementById("btn-apply-paste").textContent = ja ? "テキストから取り込む" : "Import pasted text";

    document.getElementById("storage-modal-title").textContent = ja ? "データ保存・バックアップ" : "Storage & backup";
    document.getElementById("file-bk-title").textContent = ja
      ? "1. スマホの「ファイル」アプリへ実ファイル保存（推奨）"
      : "1. Save real file to device Files app (recommended)";
    document.getElementById("file-bk-desc").textContent = ja
      ? "全ユーザーのカタログと保管メモを1つの .json ファイルとして端末に保存します。ブラウザのキャッシュを全消去してもこのファイルから即復元できます。"
      : "Saves all user tabs and freezer notes to a .json file on your phone, completely immune to browser cache clearing.";
    document.getElementById("btn-export-backup").textContent = ja ? "ファイルに保存 (.json)" : "Save file (.json)";
    document.getElementById("lbl-restore-file").textContent = ja ? "ファイルから復元" : "Restore from file";
    document.getElementById("bm-bk-title").textContent = ja
      ? "2. ブックマークURLにデータを埋め込む"
      : "2. Embed data in bookmark URL";
    document.getElementById("bm-bk-desc").textContent = ja
      ? "現在のデータをURL末尾 (#bk=...) に反映します。その状態でブックマーク登録するとキャッシュ消去の影響を受けません。"
      : "Writes your current catalog into the URL hash (#bk=...) so you can bookmark it as a cache-proof snapshot.";
    document.getElementById("btn-make-bookmark-url").textContent = ja
      ? "ブックマーク用URLをアドレスバーに反映"
      : "Update URL for bookmarking";
    document.getElementById("tabs-mgr-title").textContent = ja ? "3. 保存済みユーザータブの管理" : "3. Manage saved user tabs";

    const persistBox = document.getElementById("persist-status-box");
    if (persistBox) {
      persistBox.textContent = this.state.isPersisted
        ? (ja ? "ブラウザ永続ストレージ (IndexedDB Persist): 有効" : "Browser persistent storage: Active")
        : (ja ? "ブラウザ保存: 標準モード（ホーム画面に追加＋下の「ファイルに保存」の併用を推奨）" : "Browser storage: Standard (Add to Home Screen + Save file below recommended)");
    }

    // 1. Horizontal User Tabs
    const users = Object.keys(this.state.packages).sort();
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
            return `<button class="m-tab-btn ${this.state.activeUserTab === u ? "active" : ""}" data-utab="${esc(u)}" type="button">${esc(u)} <span class="m-tab-count">${cnt}</span></button>`;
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
              return `<div class="m-user-manage-row">
                <div><strong>${esc(u)}</strong> · ${(pkg?.items || []).length} ${ja ? "件" : "items"} <span style="font-size:11.5px;color:var(--text-muted);">(${esc(pkg?.ts || "")})</span></div>
                <button class="m-btn-danger m-btn-compact btn-del-utab" data-del-user="${esc(u)}" type="button">${ja ? "削除" : "Remove"}</button>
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
          <p>${ja ? "PCの YeastFactory 右上「スマホ同期」で表示される QR コードを読み込むと、この端末内に保存されてオフラインでいつでも参照できます。" : "Scan the Mobile QR code from YeastFactory on your PC to save your plasmid & primer catalog offline on this phone."}</p>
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

        return `
          <article class="m-card ${isFocused ? "flash-focus" : ""}" data-card-key="${esc(item.id || item.n)}">
            <div class="m-card-top">
              <div class="m-card-title-row">
                <span class="m-id-badge ${badgeCls}">${esc(idLabel)}</span>
                <span class="m-gene-name">${esc(item.n)}</span>
                <span class="m-level-pill">${esc(lvText)}</span>
              </div>
              <span class="m-bp-meta">${item.bp ? `${Number(item.bp).toLocaleString()} bp` : esc(user)}</span>
            </div>
            ${primersHtml}
            ${compsHtml}
            ${seqHtml}
            <div class="m-note-row">
              <input class="m-note-inp" data-note-key="${esc(noteKey)}" value="${esc(memo)}" placeholder="${ja ? "保管メモを追記 (例: Box 2 - A5)" : "Add storage note (e.g., Box 2 - A5)"}" />
            </div>
          </article>
        `;
      })
      .join("");
  }

  /* ----------------------------------------------------------------------- */
  /* Event Delegation                                                        */
  /* ----------------------------------------------------------------------- */
  bindEvents() {
    window.addEventListener("hashchange", () => this.consumeUrlHashPayload());

    document.getElementById("btn-lang")?.addEventListener("click", async () => {
      this.state.lang = this.state.lang === "JA" ? "EN" : "JA";
      await idbSet("lang", this.state.lang);
      this.render();
    });

    document.getElementById("btn-scan-open")?.addEventListener("click", () => {
      document.getElementById("modal-scan")?.removeAttribute("hidden");
    });
    document.getElementById("btn-scan-close")?.addEventListener("click", () => this.closeModals());

    document.getElementById("btn-storage-open")?.addEventListener("click", () => {
      this.render();
      document.getElementById("modal-storage")?.removeAttribute("hidden");
    });
    document.getElementById("btn-storage-close")?.addEventListener("click", () => this.closeModals());

    document.getElementById("btn-start-camera")?.addEventListener("click", () => this.startCameraScan());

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
    document.getElementById("btn-nudge-save")?.addEventListener("click", () => this.exportFullBackupFile());
    document.getElementById("btn-nudge-dismiss")?.addEventListener("click", () => {
      document.getElementById("backup-nudge")?.setAttribute("hidden", "");
    });
    document.getElementById("btn-make-bookmark-url")?.addEventListener("click", () => this.updateBookmarkUrl());

    // Search input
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

    // Delegated clicks for tabs, chips, component jumps, and tab deletion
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

    // Save local storage notes on change/blur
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
