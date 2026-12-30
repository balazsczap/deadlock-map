/**
 * Deadlock Death Map — UI controller, player lookup, filter pipeline, and summary metrics.
 */
(function () {
  "use strict";

  const MAP_UPDATE_DATE = "2026-09-29"; // "City Never Sleeps" map overhaul
  const STORAGE_KEY_PLAYER = "deadlock_deathmap_last_player";
  const STORAGE_KEY_CAL = "deadlock_deathmap_calibration";

  const $ = (id) => document.getElementById(id);

  const state = {
    accountId: null,
    playerName: "",
    playerAvatar: "",
    isDemo: false,

    heroesMap: DeadlockAPI.getDefaultHeroesMap(),
    mapAsset: null,
    clientVersions: [],
    customMapActive: false,
    defaultRadius: 10752,

    allDeaths: [],
    loadedMatches: [],
    filteredDeaths: [],

    fetchAbort: null,

    filters: {
      minMinute: 0,
      maxMinute: 90,
      team: "all",       // "all" | "0" | "1"
      outcome: "all",    // "all" | "win" | "loss"
      heroes: new Set(), // empty = all
      killer: "all",
      matchId: "all",
      height: "all",     // "all" | "low" | "street" | "high"
    },
  };

  let renderer = null;

  // ---------- Formatters ----------

  function fmtMatchTime(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function fmtDurationHuman(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (s === 0) return "0s";
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${rem}s`;
    return `${rem}s`;
  }

  function fmtDateShort(unixSec) {
    if (!unixSec) return "Unknown date";
    const d = new Date(unixSec * 1000);
    return d.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }

  function fmtTeam(team) {
    if (team === 0) return "Hidden King";
    if (team === 1) return "Archmother";
    return "Unknown";
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function setStatus(message, kind = "") {
    const el = $("statusBanner");
    if (!message) {
      el.classList.add("hidden");
      el.textContent = "";
      el.className = "status-banner hidden";
      return;
    }
    el.textContent = message;
    el.className = `status-banner ${kind}`.trim();
  }

  function setProgress(visible, ratio = 0, text = "") {
    const wrap = $("progressWrap");
    if (!visible) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    $("progressFill").style.width = `${pct}%`;
    $("progressText").textContent = text;
  }

  // ---------- Asset Bootstrap ----------

  function setMapSourceNote(text) {
    const el = $("mapSourceNote");
    if (el) el.textContent = text;
  }

  async function loadMapForVersion(clientVersion = null, applyApiRadius = true) {
    try {
      const mapAsset = await DeadlockAPI.fetchMapAsset(clientVersion);
      state.mapAsset = mapAsset;
      // Keep 10752 locked as default for bundled streets.webp / custom maps
      if (!state.customMapActive) {
        state.defaultRadius = mapAsset.radius || 10752;
        if (applyApiRadius) {
          $("calRadius").value = state.defaultRadius;
          renderer.setOptions({ radius: state.defaultRadius });
        }
      }
      renderer.setObjectives(mapAsset.objectives);

      if (!state.customMapActive) {
        await populateMapLayers(mapAsset.images, mapAsset.clientVersion);
      } else {
        populateMapLayerOptionsOnly(mapAsset.images);
      }
    } catch (err) {
      if (!state.customMapActive) {
        setMapSourceNote("API minimap unavailable — showing fallback schematic. You can upload a custom map image above.");
      }
    }
  }

  async function detectBundledMinimap() {
    if (window.location.protocol === "file:") return null;
    for (const candidate of ["streets.webp", "minimap.webp", "minimap.png", "minimap.jpg"]) {
      try {
        const resp = await fetch(`./${candidate}`, { method: "HEAD", cache: "no-store" });
        if (resp.ok) {
          const ct = (resp.headers.get("Content-Type") || "").toLowerCase();
          if (ct.startsWith("image/") || ct === "application/octet-stream") return candidate;
        }
      } catch (_) {}
    }
    return null;
  }

  function restoreCalibration() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CAL);
      if (!raw) return false;
      const c = JSON.parse(raw);
      if (c && typeof c === "object") {
        if (c.radius) $("calRadius").value = c.radius;
        if (c.scale) $("calScale").value = c.scale;
        if (c.offsetX != null) $("calOffsetX").value = c.offsetX;
        if (c.offsetY != null) $("calOffsetY").value = c.offsetY;
        renderer.setOptions({
          radius: Number($("calRadius").value) || state.defaultRadius,
          calScale: (Number($("calScale").value) || 100) / 100,
          offsetX: Number($("calOffsetX").value) || 0,
          offsetY: Number($("calOffsetY").value) || 0,
        });
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function initStaticAssets() {
    const hasSavedCal = restoreCalibration();

    // 1. Check if user uploaded a custom minimap in IndexedDB
    const savedCustom = await DeadlockAPI.loadCustomMap();
    if (savedCustom && savedCustom.dataUrl) {
      state.customMapActive = true;
      renderer.setMapImage(savedCustom.dataUrl);
      $("resetCustomMapBtn").classList.remove("hidden");
      setMapSourceNote(`Custom map: ${savedCustom.label}`);
    } else {
      // 2. Check for a bundled local minimap.webp / minimap.png in the repo root
      const bundled = await detectBundledMinimap();
      if (bundled) {
        state.customMapActive = true;
        renderer.setMapImage(`./${bundled}`);
        $("resetCustomMapBtn").classList.remove("hidden");
        setMapSourceNote(`Bundled map: ${bundled}`);
      }
    }

    // Load client versions first so heroes & map both request the latest client_version
    const versionsRes = await Promise.allSettled([DeadlockAPI.fetchClientVersions()]);
    let latestVersion = null;
    if (versionsRes[0].status === "fulfilled" && Array.isArray(versionsRes[0].value) && versionsRes[0].value.length) {
      state.clientVersions = versionsRes[0].value;
      latestVersion = versionsRes[0].value[0];
      const verSel = $("mapVersionSelect");
      verSel.innerHTML = "";
      for (const v of versionsRes[0].value.slice(0, 15)) {
        const opt = document.createElement("option");
        opt.value = String(v);
        opt.textContent = v === latestVersion ? `v${v} (latest)` : `v${v}`;
        verSel.appendChild(opt);
      }
      verSel.value = String(latestVersion);
    }

    const [heroesRes] = await Promise.allSettled([
      DeadlockAPI.fetchHeroesAsset(latestVersion),
      loadMapForVersion(latestVersion, !hasSavedCal),
    ]);

    if (heroesRes.status === "fulfilled" && heroesRes.value instanceof Map) {
      state.heroesMap = heroesRes.value;
      // Re-enrich already loaded deaths with live hero names/icons if user loaded early
      if (state.allDeaths.length > 0) {
        for (const d of state.allDeaths) {
          const hm = state.heroesMap.get(d.heroId);
          if (hm) {
            d.heroName = hm.name;
            d.heroIcon = hm.icon || d.heroIcon;
          }
          if (d.killerHeroId != null) {
            const km = state.heroesMap.get(d.killerHeroId);
            if (km) d.killerHeroName = km.name;
          }
        }
        rebuildDynamicFilters();
        applyFilters();
      }
    }
  }

  function sortedLayerKeys(imagesObj) {
    const keys = Object.keys(imagesObj || {});
    // Prefer high-detail plain/minimap/background layers first
    const preferredOrder = ["minimap", "plain", "background", "mid", "frame"];
    keys.sort((a, b) => {
      const ia = preferredOrder.indexOf(a);
      const ib = preferredOrder.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    return keys;
  }

  function populateMapLayerOptionsOnly(imagesObj) {
    const sel = $("mapLayerSelect");
    const keys = sortedLayerKeys(imagesObj);
    if (!keys.length) return keys;
    const prev = sel.value;
    sel.innerHTML = "";
    for (const key of keys) {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, " ");
      sel.appendChild(opt);
    }
    sel.value = keys.includes(prev) ? prev : keys[0];
    return keys;
  }

  async function populateMapLayers(imagesObj, clientVersion = null) {
    const keys = populateMapLayerOptionsOnly(imagesObj);
    if (!keys || !keys.length) {
      setMapSourceNote("API returned no map images — showing fallback schematic.");
      return;
    }
    const chosenKey = $("mapLayerSelect").value || keys[0];
    const rawUrl = imagesObj[chosenKey];
    const url = await DeadlockAPI.resolveAssetImageUrl(rawUrl);
    renderer.setMapImage(url);
    const verLabel = clientVersion ? `v${clientVersion} · ` : "";
    const fileLabel = rawUrl ? rawUrl.split("/").pop().split("?")[0] : chosenKey;
    setMapSourceNote(`API ${verLabel}${chosenKey} (${fileLabel})`);
  }

  // ---------- Player Selection & Search ----------

  function selectPlayer(accountId, name = "", avatar = "") {
    state.accountId = String(accountId);
    state.playerName = name || `Player ${accountId}`;
    state.playerAvatar = avatar || "";
    state.isDemo = false;

    $("searchResults").classList.add("hidden");
    $("selectedPlayer").classList.remove("hidden");
    $("selectedPlayerName").textContent = state.playerName;
    $("selectedPlayerId").textContent = `Account ID: ${state.accountId}`;

    const img = $("selectedPlayerAvatar");
    if (state.playerAvatar) {
      img.src = state.playerAvatar;
      img.classList.remove("hidden");
    } else {
      img.classList.add("hidden");
    }

    try {
      localStorage.setItem(
        STORAGE_KEY_PLAYER,
        JSON.stringify({
          accountId: state.accountId,
          playerName: state.playerName,
          playerAvatar: state.playerAvatar,
        })
      );
    } catch (_) {
      // Ignore storage failures
    }
  }

  function clearSelectedPlayer() {
    state.accountId = null;
    state.playerName = "";
    state.playerAvatar = "";
    $("selectedPlayer").classList.add("hidden");
    $("playerInput").value = "";
    try {
      localStorage.removeItem(STORAGE_KEY_PLAYER);
    } catch (_) {}
  }

  async function handlePlayerSearch() {
    const raw = $("playerInput").value.trim();
    if (!raw) {
      setStatus("Enter a Steam username, Account ID, Steam64 ID, or profile URL.", "warn");
      return;
    }

    setStatus("");
    const parsedId = DeadlockAPI.parseAccountIdInput(raw);
    if (parsedId) {
      selectPlayer(parsedId, `Account #${parsedId}`, "");
      // Enrich name/avatar asynchronously if available
      const profile = await DeadlockAPI.getSteamProfile(parsedId);
      if (profile && state.accountId === parsedId) {
        selectPlayer(
          parsedId,
          profile.personaname || profile.name || `Account #${parsedId}`,
          profile.avatarmedium || profile.avatar || ""
        );
      }
      return;
    }

    // Otherwise search by Steam username via Deadlock API
    const resultsEl = $("searchResults");
    resultsEl.innerHTML = `<div class="muted" style="padding:6px">Searching Steam players...</div>`;
    resultsEl.classList.remove("hidden");

    try {
      const results = await DeadlockAPI.searchSteamPlayers(raw);
      if (!results.length) {
        resultsEl.innerHTML = `<div class="muted" style="padding:6px">No players found for "${escapeHtml(raw)}". Try your numeric Steam Friend Code / Account ID.</div>`;
        return;
      }

      resultsEl.innerHTML = "";
      for (const p of results.slice(0, 10)) {
        const accId = p.account_id ?? p.accountId;
        if (!accId) continue;
        const name = p.personaname || p.name || `Account ${accId}`;
        const avatar = p.avatarmedium || p.avatar || "";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "search-result-item";
        btn.innerHTML = `
          ${avatar ? `<img src="${escapeHtml(avatar)}" alt="" />` : ""}
          <div class="selected-player-info">
            <div class="selected-player-name">${escapeHtml(name)}</div>
            <div class="selected-player-id">ID: ${escapeHtml(accId)}</div>
          </div>
        `;
        btn.addEventListener("click", () => {
          selectPlayer(accId, name, avatar);
        });
        resultsEl.appendChild(btn);
      }
    } catch (err) {
      resultsEl.classList.add("hidden");
      setStatus(`Steam search failed (${err.message}). You can still paste your Account ID directly.`, "error");
    }
  }

  // ---------- Fetching Deaths ----------

  function getCutoffUnixSeconds() {
    const val = $("cutoffDate").value;
    if (!val) return 0;
    const ms = Date.parse(`${val}T00:00:00Z`);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  }

  async function handleFetchDeaths() {
    // Allow clicking "Load Deaths" directly after typing an ID without clicking "Search" first
    const typed = $("playerInput").value.trim();
    if (!state.accountId && typed) {
      const parsed = DeadlockAPI.parseAccountIdInput(typed);
      if (parsed) {
        selectPlayer(parsed, `Account #${parsed}`, "");
      } else {
        await handlePlayerSearch();
        if (!state.accountId) return;
      }
    }

    if (!state.accountId) {
      setStatus("Select a player or enter your Steam Account ID first.", "warn");
      return;
    }

    if (state.fetchAbort) {
      state.fetchAbort.abort();
    }
    state.fetchAbort = new AbortController();
    const signal = state.fetchAbort.signal;

    $("fetchBtn").disabled = true;
    $("cancelFetchBtn").classList.remove("hidden");
    setStatus("");
    setProgress(true, 0.04, "Fetching match history...");

    try {
      const onlyStored = $("storedOnlyCheck").checked;
      const history = await DeadlockAPI.fetchMatchHistory(state.accountId, {
        onlyStored,
        signal,
      });

      const cutoffSec = getCutoffUnixSeconds();
      let filtered = history
        .filter((m) => DeadlockAPI.normalizeUnixSeconds(m.start_time) >= cutoffSec)
        .sort(
          (a, b) =>
            DeadlockAPI.normalizeUnixSeconds(b.start_time) -
            DeadlockAPI.normalizeUnixSeconds(a.start_time)
        );

      const maxLimit = Number($("maxMatchesSelect").value) || 0;
      if (maxLimit > 0 && filtered.length > maxLimit) {
        filtered = filtered.slice(0, maxLimit);
      }

      if (!filtered.length) {
        setProgress(false);
        setStatus(
          `No matches found since ${$("cutoffDate").value || "start"} (total history returned: ${history.length}). Try an earlier date.`,
          "warn"
        );
        return;
      }

      setProgress(true, 0.08, `Found ${filtered.length} matches. Loading death coordinates...`);

      const result = await DeadlockAPI.loadDeathsForMatches({
        accountId: state.accountId,
        matches: filtered,
        heroesMap: state.heroesMap,
        signal,
        onProgress: (p) => {
          const ratio = p.total ? p.done / p.total : 1;
          setProgress(
            true,
            ratio,
            `${p.phase} (${p.deathsFound} deaths · ${p.cached} cached, ${p.fetched} fetched)`
          );
        },
      });

      state.isDemo = false;
      state.allDeaths = result.deaths;
      state.loadedMatches = result.loadedMatches;
      $("emptyOverlay").classList.add("hidden");

      rebuildDynamicFilters();
      applyFilters();

      const { cached, fetched, missing, total } = result.stats;
      if (result.deaths.length === 0) {
        setStatus(
          `Checked ${total} matches (${missing} missing metadata), but no death coordinates were found. Matches may not be ingested on deadlock-api.com yet.`,
          "warn"
        );
      } else if (missing > 0) {
        setStatus(
          `Loaded ${result.deaths.length} deaths from ${total - missing}/${total} matches (${cached} cached, ${fetched} new; ${missing} lacked ingested metadata).`,
          "warn"
        );
      } else {
        setStatus(
          `Loaded ${result.deaths.length} deaths across ${total} matches (${cached} from cache, ${fetched} newly fetched).`,
          "ok"
        );
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        setStatus("Fetch cancelled.", "warn");
      } else {
        setStatus(`Error loading matches: ${err.message}`, "error");
      }
    } finally {
      $("fetchBtn").disabled = false;
      $("cancelFetchBtn").classList.add("hidden");
      setProgress(false);
      state.fetchAbort = null;
    }
  }

  function loadDemoData() {
    if (state.fetchAbort) state.fetchAbort.abort();
    const demo = DeadlockAPI.generateDemoData();
    state.isDemo = true;
    state.allDeaths = demo.deaths;
    state.loadedMatches = demo.loadedMatches;
    $("emptyOverlay").classList.add("hidden");
    setStatus(
      `Demo mode: showing ${demo.deaths.length} sample deaths across ${demo.loadedMatches.length} matches. Enter your Steam name or ID above to load your real matches.`,
      "ok"
    );
    rebuildDynamicFilters();
    applyFilters();
  }

  // ---------- Filter Pipeline ----------

  function rebuildDynamicFilters() {
    // 1. Hero Played chips with death counts
    const heroCounts = new Map();
    for (const d of state.allDeaths) {
      const prev = heroCounts.get(d.heroId) || {
        id: d.heroId,
        name: d.heroName,
        icon: d.heroIcon,
        count: 0,
      };
      prev.count++;
      heroCounts.set(d.heroId, prev);
    }

    const chipsEl = $("heroFilterChips");
    chipsEl.innerHTML = "";
    const sortedHeroes = [...heroCounts.values()].sort((a, b) => b.count - a.count);

    // Prune selected heroes that no longer exist in dataset
    for (const hid of [...state.filters.heroes]) {
      if (!heroCounts.has(hid)) state.filters.heroes.delete(hid);
    }

    if (!sortedHeroes.length) {
      chipsEl.innerHTML = `<span class="muted">No hero deaths loaded</span>`;
    } else {
      for (const h of sortedHeroes) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "hero-chip" + (state.filters.heroes.has(h.id) ? " active" : "");
        chip.dataset.heroId = String(h.id);
        chip.innerHTML = `
          ${h.icon ? `<img src="${escapeHtml(h.icon)}" alt="" />` : ""}
          <span>${escapeHtml(h.name)}</span>
          <span class="chip-count">${h.count}</span>
        `;
        chip.addEventListener("click", () => {
          if (state.filters.heroes.has(h.id)) {
            state.filters.heroes.delete(h.id);
            chip.classList.remove("active");
          } else {
            state.filters.heroes.add(h.id);
            chip.classList.add("active");
          }
          applyFilters();
        });
        chipsEl.appendChild(chip);
      }
    }

    // 2. Killer Hero dropdown
    const killerCounts = new Map();
    for (const d of state.allDeaths) {
      const k = d.killerHeroName || "Neutral / Objective";
      killerCounts.set(k, (killerCounts.get(k) || 0) + 1);
    }
    const killerSel = $("killerFilterSelect");
    const prevKiller = state.filters.killer;
    killerSel.innerHTML = `<option value="all">Any killer (${state.allDeaths.length})</option>`;
    for (const [name, cnt] of [...killerCounts.entries()].sort((a, b) => b[1] - a[1])) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = `${name} (${cnt})`;
      killerSel.appendChild(opt);
    }
    killerSel.value = killerCounts.has(prevKiller) ? prevKiller : "all";
    state.filters.killer = killerSel.value;

    // 3. Specific Match dropdown
    const matchSel = $("matchFilterSelect");
    const prevMatch = state.filters.matchId;
    matchSel.innerHTML = `<option value="all">All loaded matches (${state.loadedMatches.length})</option>`;
    for (const m of state.loadedMatches) {
      const hero = state.heroesMap.get(m.heroId);
      const heroLabel = hero ? hero.name : (state.allDeaths.find((d) => d.matchId === m.matchId)?.heroName || "");
      const opt = document.createElement("option");
      opt.value = String(m.matchId);
      opt.textContent = `${fmtDateShort(m.startTime)} · ${heroLabel ? heroLabel + " · " : ""}${m.deaths} deaths (#${m.matchId})`;
      matchSel.appendChild(opt);
    }
    const hasPrevMatch = state.loadedMatches.some((m) => String(m.matchId) === prevMatch);
    matchSel.value = hasPrevMatch ? prevMatch : "all";
    state.filters.matchId = matchSel.value;
  }

  function matchesHeightFilter(z, mode) {
    if (mode === "all") return true;
    if (mode === "low") return z < 50;
    if (mode === "street") return z >= 50 && z <= 480;
    if (mode === "high") return z > 480;
    return true;
  }

  function applyFilters() {
    const f = state.filters;
    const minSec = (Number(f.minMinute) || 0) * 60;
    const maxSec = (Number(f.maxMinute) || 999) * 60;

    const list = state.allDeaths.filter((d) => {
      if (d.gameTimeS < minSec || d.gameTimeS > maxSec) return false;
      if (f.team !== "all" && String(d.team) !== f.team) return false;
      if (f.outcome === "win" && d.won !== true) return false;
      if (f.outcome === "loss" && d.won !== false) return false;
      if (f.heroes.size > 0 && !f.heroes.has(d.heroId)) return false;
      if (f.killer !== "all" && d.killerHeroName !== f.killer) return false;
      if (f.matchId !== "all" && String(d.matchId) !== f.matchId) return false;
      if (!matchesHeightFilter(d.z, f.height)) return false;
      return true;
    });

    state.filteredDeaths = list;
    renderer.setDeaths(list);
    updateStats();
    updateLegend();
  }

  function updateStats() {
    const shown = state.filteredDeaths;
    const total = state.allDeaths.length;
    $("statDeaths").textContent = total ? `${shown.length} / ${total}` : "0";

    const uniqueMatches = new Set(shown.map((d) => d.matchId));
    $("statMatches").textContent = String(uniqueMatches.size);

    if (!shown.length) {
      $("statAvgTime").textContent = "—";
      $("statDeadTime").textContent = "—";
      $("statNemesis").textContent = "—";
      return;
    }

    const avgSec = shown.reduce((acc, d) => acc + d.gameTimeS, 0) / shown.length;
    $("statAvgTime").textContent = fmtMatchTime(avgSec);

    const totalDeadSec = shown.reduce((acc, d) => acc + (d.deathDurationS || 0), 0);
    $("statDeadTime").textContent = totalDeadSec > 0 ? fmtDurationHuman(totalDeadSec) : "—";

    const killerTally = new Map();
    for (const d of shown) {
      const name = d.killerHeroName || "Neutral / Objective";
      killerTally.set(name, (killerTally.get(name) || 0) + 1);
    }
    let topName = "—";
    let topCount = 0;
    for (const [k, v] of killerTally.entries()) {
      if (v > topCount) {
        topName = k;
        topCount = v;
      }
    }
    $("statNemesis").textContent = topCount > 0 ? `${topName} (${topCount})` : "—";
  }

  function updateLegend() {
    const el = $("mapLegend");
    const mode = renderer.options.displayMode;
    const colorBy = renderer.options.colorBy;
    const items = [];

    if (mode !== "heatmap") {
      if (colorBy === "phase") {
        items.push({ color: DeadlockColors.PHASE_COLORS.lane, label: "Laning (0–10m)" });
        items.push({ color: DeadlockColors.PHASE_COLORS.mid, label: "Mid (10–25m)" });
        items.push({ color: DeadlockColors.PHASE_COLORS.late, label: "Late (25m+)" });
      } else if (colorBy === "team") {
        items.push({ color: DeadlockColors.TEAM_COLORS[0], label: "Hidden King" });
        items.push({ color: DeadlockColors.TEAM_COLORS[1], label: "Archmother" });
      } else if (colorBy === "hero") {
        const seen = new Map();
        for (const d of state.filteredDeaths) {
          if (!seen.has(d.heroId)) {
            seen.set(d.heroId, {
              color: DeadlockColors.hashColorForHero(d.heroId),
              label: d.heroName,
            });
          }
          if (seen.size >= 8) break;
        }
        items.push(...seen.values());
      } else {
        items.push({ color: "#e84c56", label: "Death pin" });
      }
    }

    if (mode === "heatmap" || mode === "both") {
      items.push({ color: "#fc9b3a", label: "High death density" });
    }

    if (renderer.options.normalizeTeam) {
      items.push({ color: "#d9b166", label: "Normalized (your base ↓)" });
    }

    el.innerHTML = items
      .map(
        (it) =>
          `<span class="legend-item"><span class="legend-dot" style="background:${it.color}"></span>${escapeHtml(it.label)}</span>`
      )
      .join("");
  }

  // ---------- Tooltip & Inspector ----------

  function handlePinHover(death, sx, sy) {
    const tt = $("pinTooltip");
    if (!death) {
      tt.classList.add("hidden");
      return;
    }

    const outcomeText = death.won === true ? "Win" : death.won === false ? "Loss" : "—";
    tt.innerHTML = `
      <div class="tt-head">
        <span>${escapeHtml(death.heroName)}</span>
        <span>${fmtMatchTime(death.gameTimeS)}</span>
      </div>
      <div class="tt-row"><span>Killed by</span><strong>${escapeHtml(death.killerHeroName)}</strong></div>
      <div class="tt-row"><span>Team / Result</span><strong>${fmtTeam(death.team)} · ${outcomeText}</strong></div>
      <div class="tt-row"><span>Date</span><strong>${fmtDateShort(death.startTime)}</strong></div>
      ${death.deathDurationS ? `<div class="tt-row"><span>Respawn</span><strong>${death.deathDurationS}s</strong></div>` : ""}
    `;
    tt.classList.remove("hidden");

    const stage = $("mapStage").getBoundingClientRect();
    const ttW = tt.offsetWidth || 210;
    const ttH = tt.offsetHeight || 100;
    let left = sx + 16;
    let top = sy - 14;
    if (left + ttW > stage.width - 10) left = sx - ttW - 16;
    if (top + ttH > stage.height - 10) top = stage.height - ttH - 10;
    if (top < 10) top = 10;

    tt.style.left = `${left}px`;
    tt.style.top = `${top}px`;
  }

  function handlePinSelect(death) {
    const panel = $("pinInspector");
    if (!death) {
      panel.classList.add("hidden");
      return;
    }

    let killerDistStr = "—";
    if (death.killerX != null && death.killerY != null) {
      const dx = death.x - death.killerX;
      const dy = death.y - death.killerY;
      const dz = (death.z || 0) - (death.killerZ || 0);
      // Source 2 units: roughly 39.37 units per meter
      const meters = Math.sqrt(dx * dx + dy * dy + dz * dz) / 39.37;
      killerDistStr = `${meters.toFixed(1)} m`;
    }

    $("inspHero").textContent = `${death.heroName} died`;
    $("inspTime").textContent = `at ${fmtMatchTime(death.gameTimeS)} · ${fmtDateShort(death.startTime)}`;

    const outcomeText = death.won === true ? "Victory" : death.won === false ? "Defeat" : "Unknown";
    $("inspBody").innerHTML = `
      <span class="k">Killed by</span><span class="v">${escapeHtml(death.killerHeroName)}</span>
      <span class="k">Killer distance</span><span class="v">${killerDistStr}</span>
      <span class="k">Team</span><span class="v">${fmtTeam(death.team)}</span>
      <span class="k">Result</span><span class="v">${outcomeText}</span>
      <span class="k">Respawn timer</span><span class="v">${death.deathDurationS ? death.deathDurationS + "s" : "—"}</span>
      <span class="k">Match ID</span><span class="v">#${death.matchId}</span>
      <span class="k">Position (X,Y,Z)</span><span class="v">${Math.round(death.x)}, ${Math.round(death.y)}, ${Math.round(death.z)}</span>
    `;

    $("inspFocusMatchBtn").onclick = () => {
      state.filters.matchId = String(death.matchId);
      $("matchFilterSelect").value = String(death.matchId);
      applyFilters();
    };

    const link = $("inspStatlockerLink");
    if (state.isDemo) {
      link.classList.add("hidden");
    } else {
      link.classList.remove("hidden");
      link.href = `https://statlocker.gg/match/${death.matchId}`;
    }

    panel.classList.remove("hidden");
  }

  // ---------- Event Wiring ----------

  function bindUiEvents() {
    // ID Help toggle
    $("toggleIdHelpBtn").addEventListener("click", () => {
      $("idHelpBox").classList.toggle("hidden");
    });

    // Player lookup
    $("searchPlayerBtn").addEventListener("click", handlePlayerSearch);
    $("playerInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") handlePlayerSearch();
    });
    $("clearPlayerBtn").addEventListener("click", clearSelectedPlayer);

    // Date presets
    $("datePresets").addEventListener("click", (e) => {
      const btn = e.target.closest(".pill");
      if (!btn) return;
      for (const p of $("datePresets").querySelectorAll(".pill")) p.classList.remove("active");
      btn.classList.add("active");

      const preset = btn.dataset.preset;
      const now = new Date();
      if (preset === "map-update") {
        $("cutoffDate").value = MAP_UPDATE_DATE;
      } else if (preset === "30d") {
        const d = new Date(now.getTime() - 30 * 86400000);
        $("cutoffDate").value = d.toISOString().slice(0, 10);
      } else if (preset === "7d") {
        const d = new Date(now.getTime() - 7 * 86400000);
        $("cutoffDate").value = d.toISOString().slice(0, 10);
      } else if (preset === "all") {
        $("cutoffDate").value = "";
      }
    });

    $("cutoffDate").addEventListener("change", () => {
      for (const p of $("datePresets").querySelectorAll(".pill")) p.classList.remove("active");
    });

    // Fetch & Demo
    $("fetchBtn").addEventListener("click", handleFetchDeaths);
    $("cancelFetchBtn").addEventListener("click", () => {
      if (state.fetchAbort) state.fetchAbort.abort();
    });
    $("demoBtn").addEventListener("click", loadDemoData);
    $("emptyDemoBtn").addEventListener("click", loadDemoData);

    // Display mode segmented control
    $("displayModeGroup").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      for (const b of $("displayModeGroup").querySelectorAll(".seg-btn")) b.classList.remove("active");
      btn.classList.add("active");
      renderer.setOptions({ displayMode: btn.dataset.mode });
      updateLegend();
    });

    $("colorBySelect").addEventListener("change", (e) => {
      renderer.setOptions({ colorBy: e.target.value });
      updateLegend();
    });

    $("pinSizeRange").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("pinSizeValue").textContent = `${v}px`;
      renderer.setOptions({ pinSize: v });
    });

    $("pinOpacityRange").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("pinOpacityValue").textContent = `${v}%`;
      renderer.setOptions({ pinOpacity: v / 100 });
    });

    $("normalizeTeamCheck").addEventListener("change", (e) => {
      renderer.setOptions({ normalizeTeam: e.target.checked });
      updateLegend();
    });

    $("showKillerLineCheck").addEventListener("change", (e) => {
      renderer.setOptions({ showKillerLine: e.target.checked });
    });

    $("showLanesCheck").addEventListener("change", (e) => {
      renderer.setOptions({ showLanes: e.target.checked });
    });

    $("showObjectivesCheck").addEventListener("change", (e) => {
      renderer.setOptions({ showObjectives: e.target.checked });
    });

    $("mapVersionSelect").addEventListener("change", async (e) => {
      const ver = e.target.value ? Number(e.target.value) : null;
      state.customMapActive = false;
      $("resetCustomMapBtn").classList.add("hidden");
      setMapSourceNote(`Loading map v${ver || "latest"}...`);
      await loadMapForVersion(ver);
    });

    $("mapLayerSelect").addEventListener("change", async (e) => {
      if (!state.mapAsset || !state.mapAsset.images) return;
      state.customMapActive = false;
      $("resetCustomMapBtn").classList.add("hidden");
      const key = e.target.value;
      const rawUrl = state.mapAsset.images[key];
      const url = await DeadlockAPI.resolveAssetImageUrl(rawUrl);
      renderer.setMapImage(url);
      const verLabel = state.mapAsset.clientVersion ? `v${state.mapAsset.clientVersion} · ` : "";
      const fileLabel = rawUrl ? rawUrl.split("/").pop().split("?")[0] : key;
      setMapSourceNote(`API ${verLabel}${key} (${fileLabel})`);
    });

    $("uploadMapBtn").addEventListener("click", () => {
      $("customMapFile").click();
    });

    $("customMapFile").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const dataUrl = String(reader.result || "");
        if (!dataUrl) return;
        state.customMapActive = true;
        renderer.setMapImage(dataUrl);
        await DeadlockAPI.saveCustomMap(dataUrl, file.name);
        $("resetCustomMapBtn").classList.remove("hidden");
        setMapSourceNote(`Custom map: ${file.name}`);
      };
      reader.readAsDataURL(file);
      e.target.value = "";
    });

    $("resetCustomMapBtn").addEventListener("click", async () => {
      state.customMapActive = false;
      await DeadlockAPI.clearCustomMap();
      $("resetCustomMapBtn").classList.add("hidden");
      if (state.mapAsset && state.mapAsset.images) {
        await populateMapLayers(state.mapAsset.images, state.mapAsset.clientVersion);
      } else {
        await loadMapForVersion(state.clientVersions[0] || null);
      }
    });

    // Coordinate calibration
    const syncCal = () => {
      const radius = Number($("calRadius").value) || state.defaultRadius;
      const scalePct = Number($("calScale").value) || 100;
      const offsetX = Number($("calOffsetX").value) || 0;
      const offsetY = Number($("calOffsetY").value) || 0;
      renderer.setOptions({
        radius,
        calScale: scalePct / 100,
        offsetX,
        offsetY,
      });
      try {
        localStorage.setItem(
          STORAGE_KEY_CAL,
          JSON.stringify({ radius, scale: scalePct, offsetX, offsetY })
        );
      } catch (_) {}
    };
    $("calRadius").addEventListener("input", syncCal);
    $("calScale").addEventListener("input", syncCal);
    $("calOffsetX").addEventListener("input", syncCal);
    $("calOffsetY").addEventListener("input", syncCal);
    $("resetCalBtn").addEventListener("click", () => {
      $("calRadius").value = state.defaultRadius;
      $("calScale").value = 100;
      $("calOffsetX").value = 0;
      $("calOffsetY").value = 0;
      try {
        localStorage.removeItem(STORAGE_KEY_CAL);
      } catch (_) {}
      renderer.setOptions({
        radius: state.defaultRadius,
        calScale: 1,
        offsetX: 0,
        offsetY: 0,
      });
    });

    // Phase presets & minute bounds
    $("phasePresets").addEventListener("click", (e) => {
      const btn = e.target.closest(".pill");
      if (!btn) return;
      for (const p of $("phasePresets").querySelectorAll(".pill")) p.classList.remove("active");
      btn.classList.add("active");
      const mn = Number(btn.dataset.min);
      const mx = Number(btn.dataset.max);
      state.filters.minMinute = mn;
      state.filters.maxMinute = mx >= 999 ? 90 : mx;
      $("minMinuteInput").value = state.filters.minMinute;
      $("maxMinuteInput").value = state.filters.maxMinute;
      applyFilters();
    });

    const syncMinMax = () => {
      for (const p of $("phasePresets").querySelectorAll(".pill")) p.classList.remove("active");
      state.filters.minMinute = Math.max(0, Number($("minMinuteInput").value) || 0);
      state.filters.maxMinute = Math.max(0, Number($("maxMinuteInput").value) || 90);
      applyFilters();
    };
    $("minMinuteInput").addEventListener("input", syncMinMax);
    $("maxMinuteInput").addEventListener("input", syncMinMax);

    // Team filter
    $("teamFilterGroup").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      for (const b of $("teamFilterGroup").querySelectorAll(".seg-btn")) b.classList.remove("active");
      btn.classList.add("active");
      state.filters.team = btn.dataset.team;
      applyFilters();
    });

    // Outcome filter
    $("outcomeFilterGroup").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      for (const b of $("outcomeFilterGroup").querySelectorAll(".seg-btn")) b.classList.remove("active");
      btn.classList.add("active");
      state.filters.outcome = btn.dataset.outcome;
      applyFilters();
    });

    // Height filter
    $("heightFilterGroup").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      for (const b of $("heightFilterGroup").querySelectorAll(".seg-btn")) b.classList.remove("active");
      btn.classList.add("active");
      state.filters.height = btn.dataset.height;
      applyFilters();
    });

    $("clearHeroFilterBtn").addEventListener("click", () => {
      state.filters.heroes.clear();
      for (const c of $("heroFilterChips").querySelectorAll(".hero-chip")) c.classList.remove("active");
      applyFilters();
    });

    $("killerFilterSelect").addEventListener("change", (e) => {
      state.filters.killer = e.target.value;
      applyFilters();
    });

    $("matchFilterSelect").addEventListener("change", (e) => {
      state.filters.matchId = e.target.value;
      applyFilters();
    });

    $("resetFiltersBtn").addEventListener("click", () => {
      state.filters = {
        minMinute: 0,
        maxMinute: 90,
        team: "all",
        outcome: "all",
        heroes: new Set(),
        killer: "all",
        matchId: "all",
        height: "all",
      };
      $("minMinuteInput").value = 0;
      $("maxMinuteInput").value = 90;
      $("killerFilterSelect").value = "all";
      $("matchFilterSelect").value = "all";

      for (const group of ["phasePresets", "teamFilterGroup", "outcomeFilterGroup", "heightFilterGroup"]) {
        const btns = $(group).querySelectorAll("button");
        btns.forEach((b, idx) => b.classList.toggle("active", idx === 0));
      }
      for (const c of $("heroFilterChips").querySelectorAll(".hero-chip")) c.classList.remove("active");
      applyFilters();
    });

    // Map & topbar actions
    $("zoomInBtn").addEventListener("click", () => renderer.zoomByCenter(1.25));
    $("zoomOutBtn").addEventListener("click", () => renderer.zoomByCenter(1 / 1.25));
    $("zoomFitBtn").addEventListener("click", () => renderer.fitView());
    $("resetViewBtn").addEventListener("click", () => renderer.fitView());

    $("closeInspectorBtn").addEventListener("click", () => {
      renderer.setSelectedDeath(null);
      $("pinInspector").classList.add("hidden");
    });

    $("exportPngBtn").addEventListener("click", () => {
      try {
        const who = state.isDemo ? "Demo" : state.playerName || "Player";
        const caption = `Deadlock Death Map · ${who} · ${state.filteredDeaths.length} deaths (since ${$("cutoffDate").value || "all"})`;
        const dataUrl = renderer.exportPngDataUrl(caption);
        const a = document.createElement("a");
        a.href = dataUrl;
        a.download = `deadlock-deaths-${state.accountId || "demo"}.png`;
        a.click();
      } catch (err) {
        setStatus(
          "PNG export was blocked by cross-origin image rules. Run via `python server.py` so images load through the local proxy.",
          "warn"
        );
      }
    });

    $("clearCacheBtn").addEventListener("click", async () => {
      await DeadlockAPI.clearCache();
      setStatus("Cleared local browser match cache.", "ok");
    });
  }

  function restoreLastPlayer() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PLAYER);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && saved.accountId) {
        selectPlayer(saved.accountId, saved.playerName, saved.playerAvatar);
      }
    } catch (_) {}
  }

  // ---------- Boot ----------

  function init() {
    renderer = new DeathMapRenderer($("mapCanvas"), {
      onHover: handlePinHover,
      onSelect: handlePinSelect,
    });
    bindUiEvents();
    restoreLastPlayer();
    updateLegend();
    initStaticAssets();
  }

  window.addEventListener("DOMContentLoaded", init);
})();
