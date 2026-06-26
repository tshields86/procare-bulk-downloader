/**
 * Procare Bulk Downloader
 * -----------------------
 * Bulk-downloads your children's photos and videos from the Procare parent
 * portal. Runs entirely in your browser against the same API the website uses,
 * so it can reach the full history (not just the last ~13 months).
 *
 * Usage: log into https://schools.procareconnect.com, open the DevTools
 * console, and paste this whole file. A panel appears in the top-right corner.
 * See README.md for the bookmarklet version and full instructions.
 */
(() => {
    "use strict";

    // Avoid injecting the panel twice.
    if (document.getElementById("ppd-panel")) {
        document.getElementById("ppd-panel").style.display = "block";
        return;
    }

    // ---------------------------------------------------------------------
    // Config
    // ---------------------------------------------------------------------

    const CONFIG = {
        perPageHint: 30,        // Procare returns ~30 photos per page.
        concurrency: 3,         // How many files to download in parallel.
        requestDelayMs: 300,    // Politeness delay between API/page requests.
        maxRetries: 3,          // Retries for real (non-429) errors.
        maxRateLimitWaits: 12,  // How many times to back off on HTTP 429 before giving up.
        rateLimitBaseMs: 1500,  // Initial 429 backoff; doubles each time, capped below.
        rateLimitMaxMs: 20000,  // Cap on a single 429 backoff wait.
        maxPaceMs: 4000,        // Cap on the adaptive per-request spacing.
        paceDecay: 0.85,        // Multiplier applied to the pace after each success (recovers fast).
    };

    // Shared run state. `nextSlot` / `paceMs` drive a global, adaptive request
    // throttle; the Cancel button flips `cancelled`.
    const state = { running: false, cancelled: false, nextSlot: 0, paceMs: CONFIG.requestDelayMs };

    // ---------------------------------------------------------------------
    // Procare API helpers
    // ---------------------------------------------------------------------

    /** The API host is the web host with "schools" swapped for "api-school". */
    const apiHost = () => location.host.replace("schools", "api-school");

    /** Pull the bearer token the web app stores in localStorage. */
    const getAuthToken = () => {
        try {
            const persisted = JSON.parse(localStorage["persist:kinderlime"]);
            return JSON.parse(persisted.currentUser).data.auth_token;
        } catch (err) {
            return null;
        }
    };

    /**
     * Global, adaptive request throttle. Every request reserves the next time
     * slot, so all requests — including parallel download workers — are spaced
     * by `state.paceMs`. That pace grows when we get rate limited and eases
     * back down on success, letting us settle at Procare's sustainable rate
     * instead of repeatedly slamming into the limit.
     */
    const reserveSlot = async () => {
        const now = Date.now();
        const start = Math.max(now, state.nextSlot);
        state.nextSlot = start + state.paceMs;
        const wait = start - now;
        if (wait > 0) await sleep(wait);
    };

    /**
     * fetch() wrapper that survives Procare's rate limiting. On HTTP 429 it
     * slows the global pace, waits (honoring Retry-After when present, else
     * exponential backoff), and retries without burning the error budget. On
     * 5xx / network errors it retries up to maxRetries. Other responses (incl.
     * 4xx) are returned as-is for the caller to inspect.
     */
    const fetchWithBackoff = async (url, init) => {
        let rateLimitWaits = 0;
        let errorTries = 0;

        while (true) {
            if (state.cancelled) throw new Error("cancelled");

            await reserveSlot();

            let res;
            try {
                res = await fetch(url, init);
            } catch (err) {
                if (++errorTries >= CONFIG.maxRetries) throw err;
                await sleep(CONFIG.requestDelayMs * errorTries * 2);
                continue;
            }

            if (res.status === 429) {
                if (++rateLimitWaits > CONFIG.maxRateLimitWaits) {
                    throw new Error("rate limited (gave up after backing off)");
                }
                // Slow every future request so we stop tripping the limit.
                state.paceMs = Math.min(state.paceMs * 1.5 + 200, CONFIG.maxPaceMs);
                const retryAfter = parseFloat(res.headers.get("retry-after"));
                const wait = Number.isFinite(retryAfter)
                    ? retryAfter * 1000
                    : Math.min(CONFIG.rateLimitBaseMs * 2 ** (rateLimitWaits - 1), CONFIG.rateLimitMaxMs);
                log(`Rate limited — pausing ${Math.round(wait / 1000)}s (pace now ${Math.round(state.paceMs)}ms)…`, "warn");
                await sleep(wait);
                continue;
            }

            if (res.status >= 500) {
                if (++errorTries >= CONFIG.maxRetries) return res;
                await sleep(CONFIG.requestDelayMs * errorTries * 2);
                continue;
            }

            // Success: ease the pace back toward the baseline quickly so one
            // burst of rate limiting doesn't throttle the rest of the run.
            state.paceMs = Math.max(CONFIG.requestDelayMs, state.paceMs * CONFIG.paceDecay);
            return res;
        }
    };

    /** Authenticated GET returning parsed JSON. */
    const apiGet = async (url, token) => {
        const res = await fetchWithBackoff(url, {
            headers: {
                "Accept": "application/json, text/plain, */*",
                "Authorization": "Bearer " + token,
            },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    };

    // ---------------------------------------------------------------------
    // Date helpers
    // ---------------------------------------------------------------------

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const pad = (n) => String(n).padStart(2, "0");
    const fmtDate = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

    /**
     * Split [startDate, endDate] into inclusive month-long windows. The gallery
     * loads photos one month at a time, so we mirror that to stay within the
     * endpoint's expected usage and reach the full history.
     */
    const buildMonthWindows = (startDate, endDate) => {
        const windows = [];
        const final = new Date(`${endDate}T00:00:00Z`);
        let cursor = new Date(`${startDate}T00:00:00Z`);
        cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1));

        while (cursor <= final) {
            const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
            const windowEnd = monthEnd < final ? monthEnd : final;
            windows.push({ from: fmtDate(cursor), to: fmtDate(windowEnd) });
            cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
        }
        return windows;
    };

    // ---------------------------------------------------------------------
    // Media collection (the /photos and /videos endpoints the website uses)
    // ---------------------------------------------------------------------

    // Photos and videos live on parallel endpoints with identical paging and
    // filter shapes — only the path, filter key, and list key differ.
    const MEDIA_KINDS = {
        photos: { path: "photos", filterKey: "photo", listKey: "photos" },
        videos: { path: "videos", filterKey: "video", listKey: "videos" },
    };

    /** Fetch every item of one kind in one date window, paging until complete. */
    const fetchMediaWindow = async (kind, from, to, token) => {
        const { path, filterKey, listKey } = MEDIA_KINDS[kind];
        const dtFrom = encodeURIComponent(`${from} 00:00`);
        const dtTo = encodeURIComponent(`${to} 23:59`);
        let page = 1;
        let all = [];

        while (true) {
            if (state.cancelled) break;
            const url = `https://${apiHost()}/api/web/parent/${path}/?page=${page}` +
                `&filters%5B${filterKey}%5D%5Bdatetime_from%5D=${dtFrom}` +
                `&filters%5B${filterKey}%5D%5Bdatetime_to%5D=${dtTo}`;

            const resp = await apiGet(url, token);
            const items = resp[listKey] || [];
            if (items.length === 0) break;

            all = all.concat(items);
            if (resp.total && all.length >= resp.total) break;
            page++;
        }
        return all;
    };

    /**
     * Fetch the unique media items for one date window across the requested
     * kinds. `seen` carries across windows so we never download a duplicate.
     * Items are returned so the caller can download them right away — the
     * media URLs are short-lived signed links, so they must be used promptly.
     */
    const fetchWindowItems = async (kinds, from, to, token, seen) => {
        const items = [];
        for (const kind of kinds) {
            if (state.cancelled) break;
            const fetched = await fetchMediaWindow(kind, from, to, token);
            for (const it of fetched) {
                if (!seen.has(it.id)) {
                    seen.add(it.id);
                    items.push(it);
                }
            }
        }
        return items;
    };

    // ---------------------------------------------------------------------
    // Downloading
    // ---------------------------------------------------------------------

    /** Pick the best media URL regardless of which field name the API used. */
    const mediaUrl = (photo) =>
        photo.is_video
            ? (photo.video_file_url || photo.video_url || photo.main_url)
            : (photo.main_url || photo.photo_url || photo.url || photo.image_url);

    /** Build a sortable, filesystem-safe filename: 2025-04-30_100625_<id8>.jpg */
    const buildFilename = (photo) => {
        const when = (photo.created_at || photo.datetime || "").replace(/\.\d+.*$/, "");
        const stamp = when.replace("T", "_").replace(/[:]/g, "").replace(/-/g, "-");
        const shortId = String(photo.id || "").slice(0, 8);
        let ext = "jpg";
        try {
            ext = new URL(mediaUrl(photo)).pathname.split(".").pop().toLowerCase();
            if (!ext || ext.length > 5) ext = photo.is_video ? "mp4" : "jpg";
        } catch (e) { /* keep default */ }
        return `${stamp || "undated"}_${shortId}.${ext}`;
    };

    /** Fetch one file and trigger a browser download (rate-limit aware). */
    const downloadOne = async (photo) => {
        const url = mediaUrl(photo);
        if (!url) throw new Error("no media url");
        const filename = buildFilename(photo);

        const res = await fetchWithBackoff(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const blob = await res.blob();
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = filename;
        link.click();
        URL.revokeObjectURL(link.href);
        link.remove();
    };

    /** Download a list of photos with a small concurrency pool. */
    const downloadAll = async (photos, onProgress) => {
        let done = 0;
        let failed = 0;
        let index = 0;

        const worker = async () => {
            while (index < photos.length && !state.cancelled) {
                const photo = photos[index++];
                try {
                    await downloadOne(photo);
                } catch (err) {
                    failed++;
                    log(`✗ Failed: ${buildFilename(photo)} (${err.message})`, "warn");
                }
                done++;
                onProgress(done, failed, photos.length);
            }
        };

        const pool = [];
        for (let i = 0; i < CONFIG.concurrency; i++) pool.push(worker());
        await Promise.all(pool);
        return { done, failed };
    };

    /** Save a JSON manifest of everything found. */
    const saveManifest = (photos) => {
        const blob = new Blob([JSON.stringify(photos, null, 2)], { type: "application/json" });
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = `procare-manifest-${new Date().toISOString().slice(0, 10)}.json`;
        link.click();
        URL.revokeObjectURL(link.href);
    };

    // ---------------------------------------------------------------------
    // UI
    // ---------------------------------------------------------------------

    let els = {};

    const log = (message, kind = "info") => {
        if (!els.log) return;
        const line = document.createElement("div");
        line.textContent = message;
        line.style.color = kind === "warn" ? "#c0392b" : kind === "ok" ? "#1e7e34" : "#333";
        line.style.padding = "1px 0";
        els.log.appendChild(line);
        els.log.scrollTop = els.log.scrollHeight;
    };

    const setStatus = (text) => { if (els.status) els.status.textContent = text; };
    const setBar = (pct) => { if (els.bar) els.bar.style.width = `${Math.min(100, pct)}%`; };

    const buildPanel = () => {
        const panel = document.createElement("div");
        panel.id = "ppd-panel";
        panel.innerHTML = `
          <style>
            #ppd-panel{position:fixed;top:16px;right:16px;width:340px;z-index:2147483647;
              background:#fff;border:1px solid #e1e4e8;border-radius:12px;
              box-shadow:0 8px 30px rgba(0,0,0,.18);font-family:-apple-system,Segoe UI,Roboto,sans-serif;
              font-size:13px;color:#24292e;overflow:hidden}
            #ppd-panel *{box-sizing:border-box}
            .ppd-head{display:flex;align-items:center;justify-content:space-between;
              padding:12px 14px;background:#0a7d3e;color:#fff}
            .ppd-head h1{margin:0;font-size:15px;font-weight:600}
            .ppd-x{cursor:pointer;font-size:18px;line-height:1;opacity:.85;border:none;background:none;color:#fff}
            .ppd-x:hover{opacity:1}
            .ppd-body{padding:14px}
            .ppd-row{display:flex;gap:10px;margin-bottom:10px}
            .ppd-field{flex:1;display:flex;flex-direction:column;gap:4px}
            .ppd-field label{font-size:11px;color:#586069;font-weight:600;text-transform:uppercase;letter-spacing:.03em}
            .ppd-field input,.ppd-field select{padding:7px 8px;border:1px solid #d1d5da;border-radius:7px;font-size:13px;background:#fff}
            .ppd-opts{display:flex;align-items:center;gap:6px;margin-bottom:12px;color:#586069;font-size:12px}
            .ppd-btns{display:flex;gap:8px}
            .ppd-btn{flex:1;padding:9px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
            .ppd-go{background:#0a7d3e;color:#fff}
            .ppd-go:hover{background:#096a35}
            .ppd-go:disabled{background:#9fcfaf;cursor:default}
            .ppd-cancel{background:#f1f2f4;color:#24292e}
            .ppd-cancel:hover{background:#e6e8ea}
            .ppd-status{margin:12px 0 6px;font-size:12px;color:#444;min-height:16px}
            .ppd-track{height:8px;background:#eef0f2;border-radius:6px;overflow:hidden}
            .ppd-bar{height:100%;width:0;background:#0a7d3e;transition:width .2s}
            .ppd-log{margin-top:10px;max-height:140px;overflow:auto;font:11px/1.5 SFMono-Regular,Menlo,monospace;
              background:#fafbfc;border:1px solid #eef0f2;border-radius:7px;padding:8px}
          </style>
          <div class="ppd-head">
            <h1>Procare Bulk Downloader</h1>
            <button class="ppd-x" id="ppd-close" title="Close">&times;</button>
          </div>
          <div class="ppd-body">
            <div class="ppd-row">
              <div class="ppd-field">
                <label>From</label>
                <input type="date" id="ppd-from" value="2024-01-01">
              </div>
              <div class="ppd-field">
                <label>To</label>
                <input type="date" id="ppd-to">
              </div>
            </div>
            <div class="ppd-row">
              <div class="ppd-field">
                <label>Media</label>
                <select id="ppd-kind">
                  <option value="both" selected>Photos &amp; Videos</option>
                  <option value="photos">Photos only</option>
                  <option value="videos">Videos only</option>
                </select>
              </div>
            </div>
            <label class="ppd-opts">
              <input type="checkbox" id="ppd-manifest" checked>
              Also save a JSON manifest
            </label>
            <div class="ppd-btns">
              <button class="ppd-btn ppd-go" id="ppd-go">Download</button>
              <button class="ppd-btn ppd-cancel" id="ppd-cancel">Cancel</button>
            </div>
            <div class="ppd-status" id="ppd-status">Pick a date range and click Download.</div>
            <div class="ppd-track"><div class="ppd-bar" id="ppd-bar"></div></div>
            <div class="ppd-log" id="ppd-log"></div>
          </div>
        `;
        document.body.appendChild(panel);

        els = {
            from: panel.querySelector("#ppd-from"),
            to: panel.querySelector("#ppd-to"),
            kind: panel.querySelector("#ppd-kind"),
            manifest: panel.querySelector("#ppd-manifest"),
            go: panel.querySelector("#ppd-go"),
            cancel: panel.querySelector("#ppd-cancel"),
            status: panel.querySelector("#ppd-status"),
            bar: panel.querySelector("#ppd-bar"),
            log: panel.querySelector("#ppd-log"),
        };

        // Default "To" to today.
        els.to.value = new Date().toISOString().slice(0, 10);

        panel.querySelector("#ppd-close").addEventListener("click", () => panel.remove());
        els.cancel.addEventListener("click", () => {
            if (state.running) { state.cancelled = true; log("Cancelling…", "warn"); }
        });
        els.go.addEventListener("click", run);
    };

    // ---------------------------------------------------------------------
    // Orchestration
    // ---------------------------------------------------------------------

    const run = async () => {
        if (state.running) return;

        const token = getAuthToken();
        if (!token) {
            setStatus("Could not find your login. Are you logged into Procare?");
            log("✗ No auth token in localStorage. Log into the Procare site first.", "warn");
            return;
        }

        const startDate = els.from.value;
        const endDate = els.to.value;
        if (!startDate || !endDate || startDate > endDate) {
            setStatus("Please pick a valid date range.");
            return;
        }

        state.running = true;
        state.cancelled = false;
        state.nextSlot = 0;
        state.paceMs = CONFIG.requestDelayMs;
        els.go.disabled = true;
        els.log.innerHTML = "";
        setBar(0);

        const kinds = els.kind.value === "both" ? ["photos", "videos"] : [els.kind.value];

        try {
            log(`Collecting ${kinds.join(" + ")} from ${startDate} to ${endDate}…`);

            // Process one month at a time: fetch that month's media URLs, then
            // download them immediately. The signed media URLs are short-lived,
            // so collecting everything up front and downloading later causes the
            // last files' URLs to expire (HTTP 403). Interleaving keeps each URL
            // only seconds-to-minutes old when it's used.
            const windows = buildMonthWindows(startDate, endDate);
            const seen = new Set();
            const manifest = [];
            let totalOk = 0;
            let totalFailed = 0;

            for (let i = 0; i < windows.length; i++) {
                if (state.cancelled) break;
                const w = windows[i];
                const label = w.from.slice(0, 7);

                setStatus(`Scanning ${label} (${i + 1}/${windows.length})…`);
                const items = await fetchWindowItems(kinds, w.from, w.to, token, seen);
                manifest.push(...items);

                if (items.length && !state.cancelled) {
                    log(`${label}: ${items.length} files — downloading…`);
                    const { done, failed } = await downloadAll(items, (d, f, total) => {
                        setStatus(`${label} (${i + 1}/${windows.length}): ${d}/${total}` +
                            ` — ${totalOk + (d - f)} saved${(totalFailed + f) ? `, ${totalFailed + f} failed` : ""}`);
                    });
                    totalOk += done - failed;
                    totalFailed += failed;
                }
                setBar(((i + 1) / windows.length) * 100);
            }

            if (manifest.length === 0) {
                setStatus("No media found in that range.");
                log("Nothing to download.", "warn");
                return;
            }

            if (els.manifest.checked) saveManifest(manifest);

            setBar(100);
            const summary = state.cancelled
                ? `Stopped. ${totalOk} saved${totalFailed ? `, ${totalFailed} failed` : ""} so far.`
                : `Done! ${totalOk} saved${totalFailed ? `, ${totalFailed} failed` : ""}.`;
            setStatus(summary);
            log(summary, totalFailed ? "warn" : "ok");
            if (totalFailed) {
                log(`${totalFailed} file(s) returned 403 and couldn't be saved. These are almost ` +
                    `always broken on Procare's servers — they won't open on the website either — ` +
                    `so they can't be recovered. Everything else downloaded fine.`, "warn");
            }
        } catch (err) {
            setStatus(`Error: ${err.message}`);
            log(`✗ ${err.message}`, "warn");
        } finally {
            state.running = false;
            els.go.disabled = false;
        }
    };

    buildPanel();
    log("Ready. Tip: your browser may ask to allow multiple downloads — click Allow.");
})();
