/* Private hosted journal. Sessions, cloud records and downloaded photos live in this tab only. */
const MatrixCloud = (() => {
  "use strict";
  const enabled = new URLSearchParams(location.search).get("cloud") === "1";
  const $ = id => document.getElementById(id);
  const bucket = "matrix-photos";
  const configKey = "matrixPublicProjectConfigV1";
  const mimeExtensions = {"image/jpeg":"jpg", "image/png":"png", "image/webp":"webp"};
  let project, key, session, refreshing;
  let rows = new Map();
  let busy = false;
  let needsReload = false;
  let lastRead = 0;
  let cleanupWarning = "";
  let capacityRequest = 0;
  const photoAllowance = 1_000_000_000;
  const databaseAllowance = 500_000_000;

  function validBytes(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }
  function linkedPhotoBytes() {
    const paths = new Map();
    for (const row of rows.values()) {
      for (const ref of row.photos) {
        if (!ref || typeof ref.path !== "string" || !ref.path || !validBytes(ref.size)) return null;
        if (paths.has(ref.path) && paths.get(ref.path) !== ref.size) return null;
        paths.set(ref.path, ref.size);
      }
    }
    let total = 0;
    for (const size of paths.values()) total += size;
    return total;
  }
  function remaining(used, limit) {
    if (!validBytes(used)) return "未取得";
    // Round down so a small remaining balance is never overstated.
    const bytes = Math.max(0, limit - used);
    if (bytes > 0 && bytes < 100_000) return "少於 0.1 MB";
    return (Math.floor(bytes / 100_000) / 10).toLocaleString("zh-HK") + " MB";
  }
  function displayCapacity(photos, database, note) {
    $("cloudCapacitySummary").textContent = "估算餘量　圖片 " + remaining(photos, photoAllowance) +
      " ｜ 資料庫 " + remaining(database, databaseAllowance);
    $("cloudCapacityNote").textContent = note;
    $("cloudCapacity").hidden = false;
  }
  async function refreshCapacity() {
    const version = ++capacityRequest;
    const linked = linkedPhotoBytes();
    displayCapacity(linked, null, "正在核對雲端用量。");
    try {
      // This optional read uses the existing session and never delays a journal operation.
      const response = await request("/rest/v1/rpc/matrix_capacity", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"
      }, session.access_token);
      const usage = await response.json();
      if (version !== capacityRequest || !session) return;
      if (!validBytes(usage?.database_bytes)) throw new Error("invalid capacity response");
      if (validBytes(usage.photo_bytes)) {
        displayCapacity(usage.photo_bytes, usage.database_bytes,
          "圖片已計入呢個帳戶檔案夾現存嘅檔案，包括已經冇紀錄引用嘅圖片。");
      } else {
        displayCapacity(linked, usage.database_bytes, "部分檔案缺少大小，圖片餘量只按已載入紀錄估算。");
      }
    } catch (error) {
      if (version !== capacityRequest || !session) return;
      const next = error.status === 404 ? "請按設定教學執行一次容量 SQL，再撳「更新紀錄庫」。"
        : "暫時未能讀取伺服器容量。已設定容量 SQL 嘅話，可以撳「更新紀錄庫」再試。";
      displayCapacity(linked, null, "圖片只按已載入紀錄估算，未計未清理檔案。" + next);
    }
  }

  function showProgress(message) { $("cloudProgress").textContent = message; }
  function status(message, isError = false) {
    const note = $("cloudStatus");
    note.classList.toggle("cloud-error", isError);
    note.textContent = message;
  }
  function summarize() {
    const photos = [...rows.values()].reduce((n, r) => n + r.photos.length, 0);
    status(rows.size + " 筆交易 · " + photos + " 張圖片 · " +
      new Date().toLocaleTimeString("zh-HK") + cleanupWarning);
    void refreshCapacity();
  }
  async function exclusive(message, fn) {
    if (busy) throw new Error("上一個雲端操作處理中。");
    busy = true;
    showProgress(message);
    const dialog = $("cloudBusy");
    try {
      dialog.showModal();
      return await fn();
    } finally {
      dialog.close();
      busy = false;
    }
  }
  function beforeUnload(event) {
    if (busy) { event.preventDefault(); event.returnValue = ""; }
  }
  function registerWorker() {
    return navigator.serviceWorker.register("./service-worker.js", {updateViaCache:"none"});
  }
  async function verifyWorker() {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const reg = await registerWorker();
    const controller = sw.controller || reg.active;
    if (!controller) return;
    const ok = await new Promise(resolve => {
      const channel = new MessageChannel();
      const finish = value => {clearTimeout(timer); channel.port1.close(); resolve(value);};
      const timer = setTimeout(() => finish(false), 1200);
      channel.port1.onmessage = event => finish(event.data === "static-only-v1");
      controller.postMessage("matrix-private-cache-check", [channel.port2]);
    });
    if (!ok) {
      await reg.update();
      throw new Error("正在更新舊版 Matrix。請關閉所有 Matrix 分頁及已安裝嘅 App，再打開雲端版。");
    }
  }
  async function request(path, options = {}, token) {
    let response;
    try {
      response = await fetch(project + path, {
        ...options, cache:"no-store", credentials:"omit", redirect:"error",
        headers:{apikey:key, ...(token ? {Authorization:"Bearer " + token} : {}), ...options.headers}
      });
    } catch {
      throw new Error("連線中斷。請檢查網絡或 Supabase 項目狀態。");
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = new Error(body.message || body.msg || body.error_description || "HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    return response;
  }
  async function authenticate(grant, body) {
    const res = await request("/auth/v1/token?grant_type=" + grant, {
      method:"POST", signal:AbortSignal.timeout(60000), headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
    });
    const data = await res.json();
    if (!data.access_token || !data.refresh_token || !data.user?.id) throw new Error("登入資料無效");
    session = {...data, expires:Date.now() + Number(data.expires_in || 3600) * 1000};
  }
  async function refreshToken() {
    if (!refreshing) refreshing = authenticate("refresh_token", {refresh_token:session.refresh_token})
      .finally(() => {refreshing = null;});
    await refreshing;
  }
  async function api(path, options) {
    if (!session) throw new Error("請重新登入。");
    if (session.expires < Date.now() + 60000) await refreshToken();
    const token = session.access_token;
    try { return await request(path, options, token); }
    catch (e) {
      if (e.status !== 401) throw e;
      if (session.access_token === token) await refreshToken();
      return request(path, options, session.access_token);
    }
  }
  async function readRows() {
    const result = new Map();
    let after;
    while (true) {
      const q = new URLSearchParams({select:"record_id,revision,payload,photos",order:"record_id.asc",limit:"100"});
      // A standalone gt filter takes a scalar. URLSearchParams handles URL encoding.
      if (after !== undefined) q.set("record_id", "gt." + after);
      const batch = await (await api("/rest/v1/matrix_records?" + q)).json();
      if (!Array.isArray(batch)) throw new Error("紀錄庫回應無效。");
      if (!batch.length) break;
      for (const row of batch) {
        if (typeof row?.record_id !== "string" || row.payload?.id == null ||
            String(row.payload.id) !== row.record_id) {
          throw new Error("交易 ID 同紀錄內容唔一致。紀錄 ID：" + (row?.record_id ?? "缺少 ID"));
        }
        if (!Array.isArray(row.photos)) {
          throw new Error("交易嘅圖片清單格式無效。紀錄 ID：" + row.record_id);
        }
        if (result.has(row.record_id)) {
          throw new Error("雲端分頁重複傳回同一筆紀錄。紀錄 ID：" + row.record_id);
        }
        result.set(row.record_id, row);
      }
      after = batch[batch.length - 1].record_id;
    }
    rows = result;
    lastRead = Date.now();
    needsReload = false;
    summarize();
  }
  function records() { return [...rows.values()].map(row => structuredClone(row.payload)); }
  function objectPath(path, read = false) {
    if (!path.startsWith(session.user.id + "/") || path.split("/").some(x => !x || x === "." || x === ".."))
      throw new Error("圖片路徑無效");
    return "/storage/v1/object/" + (read ? "authenticated/" : "") + bucket + "/" +
      path.split("/").map(encodeURIComponent).join("/");
  }
  async function digest(blob) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
    return [...bytes].map(x => x.toString(16).padStart(2,"0")).join("");
  }
  async function downloadPhoto(ref, signal) {
    const blob = await (await api(objectPath(ref.path, true), {signal})).blob();
    if (blob.size !== ref.size || await digest(blob) !== ref.hash)
      throw new Error("下載圖片驗證失敗，請重新載入。");
    return blob.slice(0, blob.size, ref.type);
  }
  async function backupImages(records, report) {
    return exclusive("準備下載雲端圖片…", async () => {
      const result = new Map();
      const jobs = [];
      for (const record of records) {
        const row = rows.get(String(record.id));
        const expected = Number(record.imageCount || (record.hasImage ? 1 : 0));
        if (!row || row.photos.length < expected)
          throw new Error("圖片清單未齊，請更新紀錄庫後再試。紀錄 ID：" + record.id);
        const blobs = new Array(row.photos.length);
        result.set(record.id, blobs);
        row.photos.forEach((ref, index) => jobs.push({ref, index, blobs, id:record.id}));
      }
      let next = 0, done = 0, failure;
      const stop = new AbortController();
      function progress() {
        const message = "已核對雲端圖片 " + done + " / " + jobs.length;
        showProgress(message);
        report(message);
      }
      async function worker() {
        while (!failure && next < jobs.length) {
          const {ref, index, blobs, id} = jobs[next++];
          const timeout = new AbortController();
          const timer = setTimeout(() => timeout.abort(), 60000);
          try {
            const signal = AbortSignal.any([stop.signal, timeout.signal]);
            blobs[index] = await downloadPhoto(ref, signal);
            done++;
            progress();
          } catch (error) {
            if (!failure) {
              const reason = timeout.signal.aborted ? "下載超時" : error.message;
              failure = new Error("紀錄 " + id + " 第 " + (index + 1) + " 張圖片：" + reason);
              stop.abort();
            }
          } finally { clearTimeout(timer); }
        }
      }
      progress();
      await Promise.all(Array.from({length:Math.min(4, jobs.length)}, worker));
      if (failure) throw failure;
      return result;
    });
  }
  async function images(id) {
    const refs = rows.get(String(id))?.photos || [];
    const blobs = [];
    for (const ref of refs) {
      blobs.push(await downloadPhoto(ref));
    }
    return blobs;
  }
  async function uploadPhotos(blobs, old, sent) {
    const photos = [];
    const known = new Map(old.map(ref => [ref.hash + ref.type, ref]));
    for (const blob of blobs) {
      const ext = mimeExtensions[blob.type];
      if (!ext || !blob.size) throw new Error("圖片須為有效 JPEG、PNG 或 WebP。");
      const hash = await digest(blob);
      const existing = known.get(hash + blob.type);
      if (existing) { photos.push(existing); continue; }
      const path = session.user.id + "/" + crypto.randomUUID() + "." + ext;
      await api(objectPath(path), {method:"POST",headers:{"Content-Type":blob.type},body:blob});
      sent.push(path);
      const ref = {path, hash, size:blob.size, type:blob.type};
      known.set(hash + blob.type, ref);
      photos.push(ref);
    }
    return photos;
  }
  async function removePhotos(paths) {
    const unique = [...new Set(paths)];
    try {
      for (let i=0; i<unique.length; i+=100) {
        await api("/storage/v1/object/" + bucket, {
          method:"DELETE", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({prefixes:unique.slice(i,i+100)})
        });
      }
    } catch {
      cleanupWarning = " · 部分舊圖未能清理，可能仍佔 Storage 空間";
    }
  }

  // next is the Matrix view used by the action. Only changed IDs go on the wire.
  async function write(next, changedImages = new Map()) {
    if (needsReload) throw new Error("請先更新紀錄庫，核對上次儲存結果。");
    const ids = new Set(next.map(r => String(r.id)));
    if (ids.size !== next.length || next.some(r => r.id == null || r.id === ""))
      throw new Error("紀錄 ID 缺漏或重複，請先檢查備份。");
    const changes = [];
    const sent = [];
    const obsolete = [];
    let rpcStarted = false;
    try {
      let index = 0;
      for (const payload of next) {
        const id = String(payload.id);
        const old = rows.get(id);
        const updateImages = changedImages.has(payload.id);
        showProgress("正在核對交易及圖片 " + (++index) + " / " + next.length);
        if (old && !updateImages && JSON.stringify(old.payload) === JSON.stringify(payload)) continue;
        const photos = updateImages ? await uploadPhotos(changedImages.get(payload.id), old?.photos || [], sent)
          : (old?.photos || []);
        const keep = new Set(photos.map(ref => ref.path));
        obsolete.push(...(old?.photos || []).map(ref => ref.path).filter(path => !keep.has(path)));
        changes.push({op:"put", id, expected:old?.revision || null, revision:crypto.randomUUID(), payload, photos});
      }
      for (const [id, old] of rows) {
        if (ids.has(id)) continue;
        changes.push({op:"delete", id, expected:old.revision});
        obsolete.push(...old.photos.map(ref => ref.path));
      }
      if (changes.length) {
        showProgress("正在儲存 " + changes.length + " 筆雲端變更…");
        rpcStarted = true;
        await api("/rest/v1/rpc/matrix_commit", {
          method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({changes})
        });
        for (const change of changes) {
          if (change.op === "delete") rows.delete(change.id);
          else rows.set(change.id, {record_id:change.id,revision:change.revision,payload:structuredClone(change.payload),photos:change.photos});
        }
      }
    } catch (error) {
      // On a lost RPC response the server may already have committed. Retain those objects.
      if (!rpcStarted || (error.status >= 400 && error.status < 500)) await removePhotos(sent);
      if (rpcStarted) {
        needsReload = true;
        const msg = error.status === 409 ? "另一部裝置已修改或刪除同一筆紀錄。"
          : "未能確認雲端儲存結果。";
        status(msg + " 請更新紀錄庫。", true);
        throw new Error(msg + " 請抄低未儲存嘅修改，關閉編輯視窗，撳「更新紀錄庫」再核對。");
      }
      throw error;
    }
    await removePhotos(obsolete);
    summarize();
  }
  function commit(next, changedImages) {
    return exclusive("正在儲存…", () => write(next, changedImages));
  }

  function start({initialize, renderHistory, localRecords, localImages}) {
    if (navigator.serviceWorker && location.protocol !== "file:") {
      registerWorker().then(reg => reg.update()).catch(error => {
        console.warn("Matrix offline cache update unavailable", error);
      });
    }
    if (!enabled) { initialize(); return; }
    document.body.classList.add("cloud-locked");
    $("cloudLogin").hidden = false;
    $("cloudBusy").addEventListener("cancel", e => e.preventDefault());
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
    try {
      const config = JSON.parse(localStorage.getItem(configKey) || "{}");
      $("cloudUrl").value = config.project || "";
      $("cloudKey").value = config.key || "";
      $("cloudEmail").value = typeof config.email === "string" ? config.email : "";
    } catch { /* Project settings are optional. */ }
    $("cloudLogin").addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      if (form.inert) return;
      form.inert = true;
      const output = $("cloudLoginStatus");
      output.classList.remove("cloud-error");
      output.textContent = "連接私人紀錄庫…";
      try {
        const url = new URL($("cloudUrl").value.trim());
        if (url.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) ||
            url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/")
          throw new Error("請貼上 Supabase Project URL，例如 https://項目代號.supabase.co");
        project = url.origin;
        key = $("cloudKey").value.trim();
        if (!/^sb_publishable_[\w-]+$/.test(key)) throw new Error("請只輸入 sb_publishable_ 開頭嘅 Publishable key。");
        if (!window.isSecureContext || location.protocol === "file:") throw new Error("請用已部署嘅 HTTPS 網址開啟 Matrix。");
        await verifyWorker();
        await authenticate("password", {email:$("cloudEmail").value.trim(),password:$("cloudPassword").value});
        $("cloudPassword").value = "";
        await readRows();
        $("cloudLogin").hidden = true;
        $("cloudLink").hidden = true;
        $("modeLabel").textContent = "雲端紀錄庫 · " + session.user.email;
        for (const id of ["cloudRefresh","cloudMigrate","cloudLogout"]) $(id).hidden = false;
        document.body.classList.remove("cloud-locked");
        initialize();
        try {
          localStorage.setItem(configKey, JSON.stringify({project, key, email:session.user.email}));
        } catch { /* Storage may be unavailable in this browser. */ }
      } catch (e) {
        session = null;
        output.classList.add("cloud-error");
        output.textContent = "登入或讀取失敗：" + e.message;
      } finally { form.inert = false; }
    });
    async function updateHistory() {
      try { await exclusive("讀取最新紀錄…", readRows); renderHistory(); }
      catch (e) { status("更新失敗：" + e.message, true); }
    }
    function refreshVisibleHistory() {
      if (!session || busy || needsReload || Date.now() - lastRead < 30000) return;
      if (!$("history").classList.contains("active") || document.querySelector("dialog[open]")) return;
      void updateHistory();
    }
    window.addEventListener("focus", refreshVisibleHistory);
    document.querySelector('[data-tab="history"]').addEventListener("click", () => queueMicrotask(refreshVisibleHistory));
    $("cloudRefresh").onclick = updateHistory;

    $("cloudMigrate").onclick = async () => {
      try {
        await exclusive("檢查本機紀錄…", async () => {
          await readRows();
          renderHistory();
          if (rows.size) throw new Error("首次搬遷只適用於空白雲端庫。追加舊紀錄可以用「匯入／更新備份ZIP」。");
          const local = localRecords();
          if (!local.length) throw new Error("呢個瀏覽器搵唔到本機紀錄。請喺紀錄庫匯入原有含相 ZIP。");
          if (!confirm("將呢部機 " + local.length + " 筆紀錄及圖片複製到 " + session.user.email + " 嘅雲端庫？")) return;
          const files = new Map();
          for (const record of local) {
            const blobs = await localImages(record.id);
            if (blobs.length < Number(record.imageCount || (record.hasImage ? 1 : 0)))
              throw new Error("本機缺少紀錄 " + record.id + " 嘅圖片，請核對含相 ZIP，未有上載。");
            files.set(record.id, blobs);
          }
          await write(local, files);
          renderHistory();
        });
      } catch (e) { status(e.message, true); }
    };
    $("cloudLogout").onclick = async () => {
      if (busy) return;
      try { await exclusive("登出中…", () => api("/auth/v1/logout?scope=local", {method:"POST"})); }
      catch { /* Tokens are only held in this tab and are discarded on navigation. */ }
      session = null;
      capacityRequest++;
      $("cloudCapacity").hidden = true;
      rows.clear();
      location.replace(location.href);
    };
  }
  return {enabled, records, images, backupImages, commit, start};
})();
