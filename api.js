/**
 * Deadlock API client, Steam ID resolver, IndexedDB match cache,
 * defensive death_details parser, and sample demo generator.
 */
(function (global) {
  "use strict";

  const API_ORIGIN = "https://api.deadlock-api.com";
  const ASSETS_ORIGIN = "https://assets.deadlock-api.com";
  const STEAM64_BASE = 76561197960265728n;

  let proxyAvailable = null;

  async function detectProxy() {
    if (proxyAvailable !== null) return proxyAvailable;
    const host = window.location.hostname;
    if (
      window.location.protocol === "file:" ||
      (host !== "localhost" && host !== "127.0.0.1")
    ) {
      proxyAvailable = false;
      return false;
    }
    try {
      const resp = await fetch("/health", { cache: "no-store" });
      if (resp.ok) {
        const data = await resp.json();
        proxyAvailable = Boolean(data && data.proxy);
        return proxyAvailable;
      }
    } catch (_) {
      // No local Python proxy running; direct browser calls will be used.
    }
    proxyAvailable = false;
    return false;
  }

  function buildUrl(target, path, useProxy) {
    const cleanPath = path.startsWith("/") ? path : "/" + path;
    if (useProxy) {
      return `/proxy/${target}${cleanPath}`;
    }
    return (target === "assets" ? ASSETS_ORIGIN : API_ORIGIN) + cleanPath;
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const id = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(id);
        reject(new DOMException("Aborted", "AbortError"));
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Fetch JSON with automatic Retry-After backoff on 429/503 and
   * automatic fallback between direct browser fetch and local /proxy/.
   */
  async function fetchJson(target, path, options = {}) {
    const { signal, maxRetries = 4 } = options;
    const hasProxy = await detectProxy();

    // Try direct browser fetch first (works with browser DNS/VPN/proxy),
    // and fall back to local Python proxy if CORS blocks direct requests.
    const modes = hasProxy ? [false, true] : [false];
    let lastError = null;

    for (let modeIdx = 0; modeIdx < modes.length; modeIdx++) {
      const useProxy = modes[modeIdx];
      const url = buildUrl(target, path, useProxy);

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal && signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        try {
          const resp = await fetch(url, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal,
          });

          if (resp.status === 429 || resp.status === 503 || resp.status === 504) {
            if (attempt < maxRetries) {
              const retryHdr = parseFloat(resp.headers.get("Retry-After") || "");
              const waitMs = Number.isFinite(retryHdr)
                ? Math.min(Math.max(retryHdr * 1000, 600), 15000)
                : Math.min(1000 * Math.pow(2, attempt), 12000);
              await sleep(waitMs, signal);
              continue;
            }
          }

          if (!resp.ok) {
            const err = new Error(`HTTP ${resp.status} for ${path}`);
            err.status = resp.status;
            // Do not try alternate transport on clean 404/400/422 API errors.
            if (resp.status >= 400 && resp.status < 500 && resp.status !== 403) {
              throw err;
            }
            lastError = err;
            break;
          }

          return await resp.json();
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          if (err && err.status >= 400 && err.status < 500 && err.status !== 403) {
            throw err;
          }
          lastError = err;
          // Likely CORS or network error — break inner retry loop to try proxy mode if available.
          break;
        }
      }
    }

    throw lastError || new Error(`Failed to fetch ${path}`);
  }

  /**
   * Convert an external asset URL to a CORS-safe URL when local proxy is active.
   */
  async function resolveAssetImageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const hasProxy = await detectProxy();
    if (hasProxy && rawUrl.startsWith(ASSETS_ORIGIN + "/")) {
      return "/proxy/assets" + rawUrl.slice(ASSETS_ORIGIN.length);
    }
    return rawUrl;
  }

  // ---------- IndexedDB Match Metadata Cache ----------

  const DB_NAME = "deadlock-death-map-cache";
  const DB_VERSION = 2;
  const STORE_MATCHES = "match_metadata";
  const STORE_SETTINGS = "app_settings";

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_MATCHES)) {
          db.createObjectStore(STORE_MATCHES, { keyPath: "match_id" });
        }
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveCustomMap(dataUrl, label) {
    try {
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_SETTINGS, "readwrite");
        tx.objectStore(STORE_SETTINGS).put({
          key: "custom_map",
          dataUrl,
          label: label || "Custom minimap",
          savedAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {}
  }

  async function loadCustomMap() {
    try {
      const db = await openDb();
      if (!db) return null;
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_SETTINGS, "readonly");
        const req = tx.objectStore(STORE_SETTINGS).get("custom_map");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  async function clearCustomMap() {
    try {
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_SETTINGS, "readwrite");
        tx.objectStore(STORE_SETTINGS).delete("custom_map");
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {}
  }

  async function cacheGetMatch(matchId) {
    try {
      const db = await openDb();
      if (!db) return null;
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_MATCHES, "readonly");
        const req = tx.objectStore(STORE_MATCHES).get(Number(matchId));
        req.onsuccess = () => resolve(req.result ? req.result.payload : null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  async function cachePutMatch(matchId, payload) {
    try {
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_MATCHES, "readwrite");
        tx.objectStore(STORE_MATCHES).put({
          match_id: Number(matchId),
          saved_at: Date.now(),
          payload,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // Ignore quota/storage errors.
    }
  }

  async function clearCache() {
    try {
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_MATCHES, "readwrite");
        tx.objectStore(STORE_MATCHES).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // Ignore errors.
    }
  }

  // ---------- Steam ID & URL Resolution ----------

  /**
   * Parses Account ID (Steam3), Steam64 ID, [U:1:...], or tracker/Steam profile URLs.
   * Returns numeric accountId string or null if input looks like a Steam username.
   */
  function parseAccountIdInput(raw) {
    const trimmed = (raw || "").trim();
    if (!trimmed) return null;

    // Bracket Steam3 format: [U:1:167576350]
    const steam3Bracket = trimmed.match(/\[U:1:(\d+)\]/i);
    if (steam3Bracket) return steam3Bracket[1];

    // URL formats:
    // steamcommunity.com/profiles/76561198...
    // statlocker.gg/profile/167576350
    // tracklock.gg/players/167576350
    // deadlocktracker.gg/player/167576350
    const urlNum = trimmed.match(
      /(?:profiles|profile|players|player|account)\/(\d{5,20})/i
    );
    const candidate = urlNum ? urlNum[1] : /^\d{4,20}$/.test(trimmed) ? trimmed : null;
    if (!candidate) return null;

    try {
      const big = BigInt(candidate);
      if (big >= STEAM64_BASE) {
        const acc = big - STEAM64_BASE;
        if (acc > 0n && acc < 4294967296n) {
          return acc.toString();
        }
      }
      if (big > 0n && big < 4294967296n) {
        return big.toString();
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  async function searchSteamPlayers(query, signal) {
    const encoded = encodeURIComponent(query.trim());
    const data = await fetchJson(
      "api",
      `/v1/players/steam-search?search_query=${encoded}`,
      { signal, maxRetries: 2 }
    );
    return Array.isArray(data) ? data : [];
  }

  async function getSteamProfile(accountId, signal) {
    try {
      const data = await fetchJson(
        "api",
        `/v1/players/steam?account_ids=${encodeURIComponent(accountId)}`,
        { signal, maxRetries: 2 }
      );
      if (Array.isArray(data) && data.length > 0) return data[0];
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch (_) {
      // Optional enrichment; safe to ignore.
    }
    return null;
  }

  // ---------- Static Assets (Map + Heroes) ----------

  // Built-in fallback mapping of Deadlock Hero IDs (from heroes.vdata)
  // so hero names resolve immediately even before or without assets.deadlock-api.com.
  const FALLBACK_HERO_NAMES = {
    1: "Infernus",
    2: "Seven",
    3: "Vindicta",
    4: "Lady Geist",
    6: "Abrams",
    7: "Wraith",
    8: "McGinnis",
    10: "Paradox",
    11: "Dynamo",
    12: "Kelvin",
    13: "Haze",
    14: "Holliday",
    15: "Bebop",
    16: "Calico",
    17: "Grey Talon",
    18: "Mo & Krill",
    19: "Shiv",
    20: "Ivy",
    25: "Warden",
    27: "Yamato",
    31: "Lash",
    35: "Viscous",
    50: "Pocket",
    52: "Mirage",
    58: "Vyper",
    60: "Sinclair",
    63: "Mina",
    64: "Drifter",
    65: "Venator",
    66: "Victor",
    67: "Paige",
    69: "The Doorman",
    72: "Billy",
    76: "Graves",
    77: "Apollo",
    78: "Deadman Danny",
    79: "Rem",
    80: "Silver",
    81: "Celeste",
    82: "Opera",
    84: "Rat King",
    85: "Solomon",
    86: "Violet",
    87: "Nurse Harrow",
    88: "Baba",
  };

  function getDefaultHeroesMap() {
    const map = new Map();
    for (const [idStr, name] of Object.entries(FALLBACK_HERO_NAMES)) {
      const id = Number(idStr);
      map.set(id, { id, name, icon: "" });
    }
    return map;
  }

  async function fetchClientVersions() {
    for (const path of ["/v1/client-versions", "/v1/assets/client-versions"]) {
      try {
        const data = await fetchJson("assets", path, { maxRetries: 1 });
        if (Array.isArray(data) && data.length > 0) {
          return data
            .map((v) => Number(v))
            .filter((v) => Number.isFinite(v) && v > 0)
            .sort((a, b) => b - a);
        }
      } catch (_) {
        // Try next path
      }
    }
    return [];
  }

  async function fetchMapAsset(clientVersion = null) {
    const query = clientVersion ? `?client_version=${encodeURIComponent(clientVersion)}` : "";
    let raw = null;
    let lastErr = null;
    for (const path of [`/v1/map${query}`, "/v1/map"]) {
      try {
        raw = await fetchJson("assets", path, { maxRetries: 2 });
        if (raw && typeof raw === "object") break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!raw) throw lastErr || new Error("Failed to load map asset");

    const radius = Number(raw.radius) > 0 ? Number(raw.radius) : 10752;
    const rawImages = raw.images || {};
    const images = {};

    for (const [k, v] of Object.entries(rawImages)) {
      if (typeof v === "string" && (v.startsWith("http") || v.startsWith("/"))) {
        images[k] = v.startsWith("/") ? ASSETS_ORIGIN + v : v;
      }
    }

    return {
      radius,
      images,
      objectives: raw.objective_positions || null,
      clientVersion: clientVersion || raw.client_version || null,
      raw,
    };
  }

  async function fetchHeroesAsset(clientVersion = null) {
    const map = getDefaultHeroesMap();
    const query = clientVersion ? `?client_version=${encodeURIComponent(clientVersion)}` : "";
    let raw = null;
    for (const path of [`/v2/heroes${query}`, "/v2/heroes"]) {
      try {
        const res = await fetchJson("assets", path, { maxRetries: 2 });
        if (Array.isArray(res) && res.length > 0) {
          raw = res;
          break;
        }
      } catch (_) {}
    }
    if (Array.isArray(raw)) {
      for (const h of raw) {
        if (h && h.id != null) {
          const id = Number(h.id);
          const imgs = h.images || {};
          const icon =
            imgs.minimap_image_webp ||
            imgs.minimap_image ||
            imgs.icon_image_small_webp ||
            imgs.icon_image_small ||
            imgs.icon_hero_card_webp ||
            imgs.icon_hero_card ||
            "";
          map.set(id, {
            id,
            name: h.name || FALLBACK_HERO_NAMES[id] || h.class_name || `Hero #${id}`,
            icon,
          });
        }
      }
    }
    return map;
  }

  // ---------- Match History & Metadata ----------

  function normalizeUnixSeconds(val) {
    if (val == null) return 0;
    if (typeof val === "number") {
      return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
    }
    if (typeof val === "string") {
      if (/^\d+$/.test(val)) return normalizeUnixSeconds(Number(val));
      const parsed = Date.parse(val);
      return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
    }
    return 0;
  }

  function normalizeTeam(val) {
    if (val === 0 || val === "0" || val === "Team0" || val === "Amber" || val === "amber" || val === "HiddenKing" || val === "Hidden King") return 0;
    if (val === 1 || val === "1" || val === "Team1" || val === "Sapphire" || val === "sapphire" || val === "Archmother") return 1;
    // Some Valve protos use 2 = Team 0 (Hidden King), 3 = Team 1 (Archmother)
    if (val === 2 || val === "2") return 0;
    if (val === 3 || val === "3") return 1;
    return null;
  }

  async function fetchMatchHistory(accountId, options = {}) {
    const { onlyStored = false, signal } = options;
    const base = `/v1/players/${encodeURIComponent(accountId)}/match-history`;
    const primary = onlyStored ? `${base}?only_stored_history=true` : base;

    try {
      const list = await fetchJson("api", primary, { signal, maxRetries: 3 });
      return Array.isArray(list) ? list : [];
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      if (!onlyStored) {
        // Automatic fallback to stored history if live GC history fails.
        const fallback = await fetchJson("api", `${base}?only_stored_history=true`, {
          signal,
          maxRetries: 3,
        });
        return Array.isArray(fallback) ? fallback : [];
      }
      throw err;
    }
  }

  function parseCoord3(val) {
    if (!val) return null;
    if (Array.isArray(val) && val.length >= 2) {
      const x = Number(val[0]);
      const y = Number(val[1]);
      const z = val.length >= 3 ? Number(val[2]) : 0;
      if (Number.isFinite(x) && Number.isFinite(y)) {
        return { x, y, z: Number.isFinite(z) ? z : 0 };
      }
    }
    if (typeof val === "object") {
      const x = Number(val.x ?? val.pos_x ?? val[0]);
      const y = Number(val.y ?? val.pos_y ?? val[1]);
      const z = Number(val.z ?? val.pos_z ?? val[2] ?? 0);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        return { x, y, z: Number.isFinite(z) ? z : 0 };
      }
    }
    return null;
  }

  function getMatchPlayers(meta) {
    if (!meta || typeof meta !== "object") return [];
    if (meta.match_info && Array.isArray(meta.match_info.players)) {
      return meta.match_info.players;
    }
    if (Array.isArray(meta.players)) {
      return meta.players;
    }
    return [];
  }

  /**
   * Defensively extracts all death events for a given accountId from a match metadata object.
   * Supports both protobuf array-of-objects and ClickHouse columnar parallel arrays.
   */
  function extractPlayerDeaths(meta, accountId, historySummary, heroesMap) {
    const info = (meta && meta.match_info) || meta || {};
    const players = getMatchPlayers(meta);
    const targetAcc = Number(accountId);
    const player = players.find((p) => Number(p.account_id) === targetAcc);

    if (!player) return { foundPlayer: false, deaths: [] };

    const slotToPlayer = new Map();
    for (const p of players) {
      if (p.player_slot != null) slotToPlayer.set(Number(p.player_slot), p);
    }

    const matchId = Number(
      info.match_id ?? meta.match_id ?? (historySummary && historySummary.match_id) ?? 0
    );
    const startTime =
      normalizeUnixSeconds(info.start_time ?? meta.start_time) ||
      normalizeUnixSeconds(historySummary && historySummary.start_time);
    const durationS = Number(
      info.duration_s ?? meta.duration_s ?? (historySummary && historySummary.match_duration_s) ?? 0
    );

    const team =
      normalizeTeam(player.team ?? player.player_team) ??
      normalizeTeam(historySummary && historySummary.player_team);
    const winningTeam = normalizeTeam(
      info.winning_team ?? meta.winning_team ?? (historySummary && historySummary.match_result)
    );
    const won =
      team !== null && winningTeam !== null
        ? team === winningTeam
        : historySummary && historySummary.match_result != null && team !== null
          ? Number(historySummary.match_result) === team
          : null;

    const heroId = Number(player.hero_id ?? (historySummary && historySummary.hero_id) ?? 0);
    const heroMeta = heroesMap.get(heroId);
    const heroName = heroMeta ? heroMeta.name : heroId ? `Hero #${heroId}` : "Unknown Hero";
    const heroIcon = heroMeta ? heroMeta.icon : "";

    const rawDetails = player.death_details ?? player.deaths_details ?? null;
    const rawList = [];

    if (Array.isArray(rawDetails)) {
      // Shape A: [{ game_time_s, killer_player_slot, death_pos, killer_pos, death_duration_s }]
      for (const item of rawDetails) {
        if (!item || typeof item !== "object") continue;
        const dPos =
          parseCoord3(item.death_pos) ||
          parseCoord3(item.position) ||
          parseCoord3(item.pos) ||
          (item.death_pos_x != null
            ? parseCoord3([item.death_pos_x, item.death_pos_y, item.death_pos_z ?? 0])
            : null);
        if (!dPos) continue;
        const kPos =
          parseCoord3(item.killer_pos) ||
          parseCoord3(item.killer_position) ||
          (item.killer_pos_x != null
            ? parseCoord3([item.killer_pos_x, item.killer_pos_y, item.killer_pos_z ?? 0])
            : null);
        rawList.push({
          gameTimeS: Number(item.game_time_s ?? item.time_s ?? item.timestamp ?? 0),
          killerSlot:
            item.killer_player_slot != null ? Number(item.killer_player_slot) : null,
          deathDurationS: Number(item.death_duration_s ?? 0),
          dPos,
          kPos,
        });
      }
    } else if (rawDetails && typeof rawDetails === "object") {
      // Shape B: columnar parallel arrays { game_time_s: [...], death_pos: [...], ... }
      const posArr = rawDetails.death_pos || rawDetails.position || [];
      const timeArr = rawDetails.game_time_s || [];
      const killerSlotArr = rawDetails.killer_player_slot || [];
      const killerPosArr = rawDetails.killer_pos || [];
      const durArr = rawDetails.death_duration_s || [];
      const count = Array.isArray(posArr) ? posArr.length : 0;

      for (let i = 0; i < count; i++) {
        const dPos = parseCoord3(posArr[i]);
        if (!dPos) continue;
        const kPos = parseCoord3(killerPosArr[i]);
        rawList.push({
          gameTimeS: Number(timeArr[i] ?? 0),
          killerSlot: killerSlotArr[i] != null ? Number(killerSlotArr[i]) : null,
          deathDurationS: Number(durArr[i] ?? 0),
          dPos,
          kPos,
        });
      }
    }

    const deaths = rawList.map((entry, idx) => {
      const killerPlayer =
        entry.killerSlot != null ? slotToPlayer.get(entry.killerSlot) : null;
      const killerHeroId = killerPlayer ? Number(killerPlayer.hero_id) : null;
      const killerHeroMeta = killerHeroId != null ? heroesMap.get(killerHeroId) : null;
      const killerHeroName = killerPlayer
        ? killerHeroMeta
          ? killerHeroMeta.name
          : `Hero #${killerHeroId}`
        : "Neutral / Objective";

      return {
        id: `${matchId}_${idx}`,
        matchId,
        startTime,
        durationS,
        team,
        won,
        heroId,
        heroName,
        heroIcon,
        gameTimeS: entry.gameTimeS,
        deathDurationS: entry.deathDurationS,
        killerSlot: entry.killerSlot,
        killerHeroId,
        killerHeroName,
        x: entry.dPos.x,
        y: entry.dPos.y,
        z: entry.dPos.z,
        killerX: entry.kPos ? entry.kPos.x : null,
        killerY: entry.kPos ? entry.kPos.y : null,
        killerZ: entry.kPos ? entry.kPos.z : null,
      };
    });

    return {
      foundPlayer: true,
      hasDeathField: rawDetails !== null,
      reportedDeaths: Number(player.deaths ?? (historySummary && historySummary.player_deaths) ?? 0),
      deaths,
    };
  }

  /**
   * Fetches metadata for a list of match summaries with IndexedDB caching,
   * automatic bulk-endpoint probe, and polite per-match fallback.
   */
  async function loadDeathsForMatches({
    accountId,
    matches,
    heroesMap,
    signal,
    onProgress,
  }) {
    const total = matches.length;
    const summaryById = new Map(matches.map((m) => [Number(m.match_id), m]));

    const allDeaths = [];
    const loadedMatches = [];
    let cachedCount = 0;
    let fetchedCount = 0;
    let missingCount = 0;
    let doneCount = 0;

    const toFetch = [];

    // 1. Check local IndexedDB cache first
    for (const m of matches) {
      if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
      const mid = Number(m.match_id);
      const cached = await cacheGetMatch(mid);
      if (cached) {
        cachedCount++;
        doneCount++;
        const extracted = extractPlayerDeaths(cached, accountId, m, heroesMap);
        if (extracted.foundPlayer) {
          allDeaths.push(...extracted.deaths);
          loadedMatches.push({
            matchId: mid,
            startTime: normalizeUnixSeconds(m.start_time),
            heroId: Number(m.hero_id ?? 0),
            deaths: extracted.deaths.length,
          });
        }
      } else {
        toFetch.push(m);
      }
    }

    if (onProgress) {
      onProgress({
        done: doneCount,
        total,
        cached: cachedCount,
        fetched: fetchedCount,
        missing: missingCount,
        deathsFound: allDeaths.length,
        phase: toFetch.length ? "Fetching uncached matches..." : "Loaded from cache!",
      });
    }

    // 2. Try bulk metadata endpoint on first small chunk to see if death_details are included
    let bulkSupported = false;
    let remaining = [...toFetch];

    if (remaining.length > 1) {
      const probeChunk = remaining.slice(0, 20);
      const idsParam = probeChunk.map((m) => Number(m.match_id)).join(",");
      try {
        const bulkResp = await fetchJson(
          "api",
          `/v1/matches/metadata?match_ids=${idsParam}&include_player_info=true&include_player_death_details=true`,
          { signal, maxRetries: 1 }
        );
        const items = Array.isArray(bulkResp) ? bulkResp : [];
        // Verify that returned bulk items actually include death_details coordinates
        let usable = false;
        for (const item of items) {
          const mid = Number(item.match_id ?? (item.match_info && item.match_info.match_id));
          const ext = extractPlayerDeaths(item, accountId, summaryById.get(mid), heroesMap);
          if (ext.deaths.length > 0 || (ext.foundPlayer && ext.hasDeathField && ext.reportedDeaths === 0)) {
            usable = true;
            break;
          }
        }
        if (usable && items.length > 0) {
          bulkSupported = true;
          const gotIds = new Set();
          for (const item of items) {
            const mid = Number(item.match_id ?? (item.match_info && item.match_info.match_id));
            if (!mid) continue;
            gotIds.add(mid);
            await cachePutMatch(mid, item);
            fetchedCount++;
            doneCount++;
            const m = summaryById.get(mid);
            const ext = extractPlayerDeaths(item, accountId, m, heroesMap);
            if (ext.foundPlayer) {
              allDeaths.push(...ext.deaths);
              loadedMatches.push({
                matchId: mid,
                startTime: normalizeUnixSeconds(m && m.start_time),
                heroId: Number((m && m.hero_id) ?? 0),
                deaths: ext.deaths.length,
              });
            }
          }
          // Any IDs not returned by bulk probe stay in remaining for per-match check or missing count
          const missedInProbe = probeChunk.filter((m) => !gotIds.has(Number(m.match_id)));
          missingCount += missedInProbe.length;
          doneCount += missedInProbe.length;
          remaining = remaining.slice(probeChunk.length);

          if (onProgress) {
            onProgress({
              done: doneCount,
              total,
              cached: cachedCount,
              fetched: fetchedCount,
              missing: missingCount,
              deathsFound: allDeaths.length,
              phase: "Fetching match batches...",
            });
          }
        }
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        bulkSupported = false;
      }
    }

    // 3. If bulk works, fetch remaining in chunks of 25
    if (bulkSupported && remaining.length > 0) {
      const chunkSize = 25;
      for (let i = 0; i < remaining.length; i += chunkSize) {
        if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
        const chunk = remaining.slice(i, i + chunkSize);
        const idsParam = chunk.map((m) => Number(m.match_id)).join(",");
        try {
          const bulkResp = await fetchJson(
            "api",
            `/v1/matches/metadata?match_ids=${idsParam}&include_player_info=true&include_player_death_details=true`,
            { signal, maxRetries: 3 }
          );
          const items = Array.isArray(bulkResp) ? bulkResp : [];
          const gotIds = new Set();
          for (const item of items) {
            const mid = Number(item.match_id ?? (item.match_info && item.match_info.match_id));
            if (!mid) continue;
            gotIds.add(mid);
            await cachePutMatch(mid, item);
            fetchedCount++;
            doneCount++;
            const m = summaryById.get(mid);
            const ext = extractPlayerDeaths(item, accountId, m, heroesMap);
            if (ext.foundPlayer) {
              allDeaths.push(...ext.deaths);
              loadedMatches.push({
                matchId: mid,
                startTime: normalizeUnixSeconds(m && m.start_time),
                heroId: Number((m && m.hero_id) ?? 0),
                deaths: ext.deaths.length,
              });
            }
          }
          const missed = chunk.length - gotIds.size;
          if (missed > 0) {
            missingCount += missed;
            doneCount += missed;
          }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          missingCount += chunk.length;
          doneCount += chunk.length;
        }

        if (onProgress) {
          onProgress({
            done: doneCount,
            total,
            cached: cachedCount,
            fetched: fetchedCount,
            missing: missingCount,
            deathsFound: allDeaths.length,
            phase: `Fetched ${doneCount}/${total} matches...`,
          });
        }
      }
      remaining = [];
    }

    // 4. Otherwise fetch per-match with polite concurrency (3 workers)
    if (remaining.length > 0) {
      let cursor = 0;
      const concurrency = 3;

      async function worker() {
        while (cursor < remaining.length) {
          if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
          const idx = cursor++;
          const m = remaining[idx];
          const mid = Number(m.match_id);

          try {
            const meta = await fetchJson("api", `/v1/matches/${mid}/metadata`, {
              signal,
              maxRetries: 3,
            });
            await cachePutMatch(mid, meta);
            fetchedCount++;
            const ext = extractPlayerDeaths(meta, accountId, m, heroesMap);
            if (ext.foundPlayer) {
              allDeaths.push(...ext.deaths);
              loadedMatches.push({
                matchId: mid,
                startTime: normalizeUnixSeconds(m.start_time),
                heroId: Number(m.hero_id ?? 0),
                deaths: ext.deaths.length,
              });
            }
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
            missingCount++;
          } finally {
            doneCount++;
            if (onProgress) {
              onProgress({
                done: doneCount,
                total,
                cached: cachedCount,
                fetched: fetchedCount,
                missing: missingCount,
                deathsFound: allDeaths.length,
                phase: `Fetched ${doneCount}/${total} matches...`,
              });
            }
          }
          // Gentle pacing to stay well inside API rate limits.
          await sleep(120, signal);
        }
      }

      const workers = Array.from({ length: Math.min(concurrency, remaining.length) }, () =>
        worker()
      );
      await Promise.all(workers);
    }

    loadedMatches.sort((a, b) => b.startTime - a.startTime);

    return {
      deaths: allDeaths,
      loadedMatches,
      stats: {
        total,
        cached: cachedCount,
        fetched: fetchedCount,
        missing: missingCount,
      },
    };
  }

  // ---------- Sample Demo Data Generator ----------

  function generateDemoData() {
    // Seeded pseudo-random generator for consistent, realistic hotspots across The Cursed Apple's 3 lanes
    let seed = 20260929;
    function rand() {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    function gauss() {
      return (rand() + rand() + rand() - 1.5) * 0.85;
    }

    const demoHeroes = [
      { id: 1, name: "Infernus" },
      { id: 2, name: "Seven" },
      { id: 3, name: "Vindicta" },
      { id: 4, name: "Lady Geist" },
      { id: 6, name: "Abrams" },
      { id: 7, name: "Wraith" },
      { id: 10, name: "Paradox" },
      { id: 11, name: "Dynamo" },
      { id: 13, name: "Haze" },
      { id: 15, name: "Bebop" },
      { id: 31, name: "Lash" },
      { id: 50, name: "Pocket" },
    ];

    const playedPool = [demoHeroes[0], demoHeroes[4], demoHeroes[6], demoHeroes[9], demoHeroes[11]];

    // Hotspots roughly corresponding to Deadlock's 3-lane map (Green west, Blue center, Yellow east, Mid-Boss pit, bases)
    const hotspots = [
      { name: "Mid-Boss Pit", x: 0, y: 0, z: -220, spread: 1050, phase: [12, 34] },
      { name: "Broadway (Blue) Mid", x: 0, y: 2200, z: 180, spread: 1300, phase: [2, 26] },
      { name: "Broadway (Blue) South", x: 0, y: -2300, z: 180, spread: 1300, phase: [2, 24] },
      { name: "Greenwich (Green) West", x: -6100, y: 400, z: 240, spread: 1200, phase: [1, 22] },
      { name: "Greenwich Walker North", x: -5700, y: 3600, z: 320, spread: 950, phase: [10, 30] },
      { name: "York (Yellow) East", x: 6100, y: -300, z: 240, spread: 1200, phase: [1, 22] },
      { name: "York Walker South", x: 5700, y: -3500, z: 320, spread: 950, phase: [10, 30] },
      { name: "Archmother Base Siege", x: 0, y: 7400, z: 390, spread: 1450, phase: [22, 42] },
      { name: "Hidden King Base Defense", x: 0, y: -7400, z: 390, spread: 1450, phase: [22, 42] },
      { name: "West Jungle Camps", x: -3200, y: 1500, z: 140, spread: 1100, phase: [8, 28] },
      { name: "East Jungle Camps", x: 3200, y: -1500, z: 140, spread: 1100, phase: [8, 28] },
      { name: "Rooftop Sniper Gank", x: 1900, y: 2600, z: 880, spread: 900, phase: [11, 32] },
    ];

    const deaths = [];
    const loadedMatches = [];
    const baseTimestamp = Math.floor(Date.UTC(2026, 9, 1, 18, 0, 0) / 1000);

    for (let m = 0; m < 18; m++) {
      const matchId = 48291000 + m * 137;
      const startTime = baseTimestamp + m * 86400 * 4 + Math.floor(rand() * 20000);
      const durationS = 1500 + Math.floor(rand() * 1100);
      const team = m % 2;
      const won = rand() > 0.45;
      const played = playedPool[Math.floor(rand() * playedPool.length)];
      const numDeaths = 3 + Math.floor(rand() * 6);

      for (let d = 0; d < numDeaths; d++) {
        const spot = hotspots[Math.floor(rand() * hotspots.length)];
        const minS = spot.phase[0] * 60;
        const maxS = Math.min(durationS - 20, spot.phase[1] * 60);
        const gameTimeS = Math.max(45, Math.floor(minS + rand() * Math.max(120, maxS - minS)));
        const x = Math.max(-9600, Math.min(9600, spot.x + gauss() * spot.spread));
        const y = Math.max(-9600, Math.min(9600, spot.y + gauss() * spot.spread));
        const z = Math.round(spot.z + gauss() * 160);

        const angle = rand() * Math.PI * 2;
        const dist = 250 + rand() * 1400;
        const killerX = x + Math.cos(angle) * dist;
        const killerY = y + Math.sin(angle) * dist;
        const killerZ = z + Math.round(gauss() * 120);

        const isNeutral = rand() < 0.06;
        const killer = isNeutral
          ? null
          : demoHeroes[Math.floor(rand() * demoHeroes.length)];

        deaths.push({
          id: `${matchId}_${d}`,
          matchId,
          startTime,
          durationS,
          team,
          won,
          heroId: played.id,
          heroName: played.name,
          heroIcon: "",
          gameTimeS,
          deathDurationS: Math.round(12 + (gameTimeS / 60) * 1.65),
          killerSlot: killer ? 6 + Math.floor(rand() * 6) : null,
          killerHeroId: killer ? killer.id : null,
          killerHeroName: killer ? killer.name : "Neutral / Objective",
          x: Math.round(x),
          y: Math.round(y),
          z,
          killerX: Math.round(killerX),
          killerY: Math.round(killerY),
          killerZ,
        });
      }

      loadedMatches.push({
        matchId,
        startTime,
        heroId: played.id,
        deaths: numDeaths,
      });
    }

    loadedMatches.sort((a, b) => b.startTime - a.startTime);

    return {
      deaths,
      loadedMatches,
      stats: { total: loadedMatches.length, cached: 0, fetched: loadedMatches.length, missing: 0 },
    };
  }

  global.DeadlockAPI = {
    detectProxy,
    resolveAssetImageUrl,
    parseAccountIdInput,
    searchSteamPlayers,
    getSteamProfile,
    getDefaultHeroesMap,
    FALLBACK_HERO_NAMES,
    fetchClientVersions,
    fetchMapAsset,
    fetchHeroesAsset,
    saveCustomMap,
    loadCustomMap,
    clearCustomMap,
    fetchMatchHistory,
    loadDeathsForMatches,
    clearCache,
    normalizeUnixSeconds,
    generateDemoData,
  };
})(window);
