/**
 * Interactive zoomable/pannable Deadlock Death Map renderer (Canvas 2D).
 * Supports static pins, Gaussian density heatmap, killer vector arrows,
 * objective markers, 180-degree team normalization, and PNG export.
 */
(function (global) {
  "use strict";

  const MAP_SIZE = 1024;

  // Traced street-center lane geometry for streets.webp (City Never Sleeps 3-lane map)
  // Exact 180-degree rotational symmetry around (0.500, 0.500)
  const LANE_PATHS = {
    yellow: {
      name: "YORK",
      color: "#e6c449",
      glow: "rgba(230, 196, 73, 0.24)",
      labelPos: [0.105, 0.500],
      pts: [
        [0.520, 0.145],
        [0.445, 0.175],
        [0.348, 0.215],
        [0.335, 0.320],
        [0.255, 0.340],
        [0.172, 0.378],
        [0.125, 0.455],
        [0.105, 0.500],
        [0.120, 0.585],
        [0.165, 0.665],
        [0.245, 0.740],
        [0.335, 0.795],
        [0.405, 0.860],
      ],
    },
    blue: {
      name: "BROADWAY",
      color: "#5aa8ff",
      glow: "rgba(90, 168, 255, 0.24)",
      labelPos: [0.500, 0.445],
      pts: [
        [0.560, 0.120],
        [0.560, 0.235],
        [0.560, 0.330],
        [0.500, 0.385],
        [0.500, 0.500],
        [0.500, 0.615],
        [0.440, 0.670],
        [0.440, 0.765],
        [0.440, 0.880],
      ],
    },
    green: {
      name: "GREENWICH",
      color: "#4cc98b",
      glow: "rgba(76, 201, 139, 0.24)",
      labelPos: [0.895, 0.500],
      pts: [
        [0.595, 0.140],
        [0.665, 0.205],
        [0.755, 0.260],
        [0.835, 0.335],
        [0.880, 0.415],
        [0.895, 0.500],
        [0.875, 0.545],
        [0.828, 0.622],
        [0.745, 0.660],
        [0.665, 0.680],
        [0.652, 0.785],
        [0.555, 0.825],
        [0.480, 0.855],
      ],
    },
  };

  // Fallback objective markers along the 3 lanes if API objective_positions are unavailable
  const FALLBACK_OBJECTIVES = [
    // Patrons / Cores
    { key: "team1_core", u: 0.560, v: 0.105, team: 1, kind: "core" },
    { key: "team0_core", u: 0.440, v: 0.895, team: 0, kind: "core" },
    // Tier 2 Walkers (Archmother = top, Hidden King = bottom)
    { key: "team1_tier2_1", u: 0.348, v: 0.215, team: 1, kind: "walker", lane: "yellow" },
    { key: "team1_tier2_2", u: 0.560, v: 0.235, team: 1, kind: "walker", lane: "blue" },
    { key: "team1_tier2_3", u: 0.755, v: 0.260, team: 1, kind: "walker", lane: "green" },
    { key: "team0_tier2_1", u: 0.245, v: 0.740, team: 0, kind: "walker", lane: "yellow" },
    { key: "team0_tier2_2", u: 0.440, v: 0.765, team: 0, kind: "walker", lane: "blue" },
    { key: "team0_tier2_3", u: 0.652, v: 0.785, team: 0, kind: "walker", lane: "green" },
    // Tier 1 Guardians
    { key: "team1_tier1_1", u: 0.172, v: 0.378, team: 1, kind: "guardian", lane: "yellow" },
    { key: "team1_tier1_2", u: 0.500, v: 0.385, team: 1, kind: "guardian", lane: "blue" },
    { key: "team1_tier1_3", u: 0.880, v: 0.415, team: 1, kind: "guardian", lane: "green" },
    { key: "team0_tier1_1", u: 0.120, v: 0.585, team: 0, kind: "guardian", lane: "yellow" },
    { key: "team0_tier1_2", u: 0.500, v: 0.615, team: 0, kind: "guardian", lane: "blue" },
    { key: "team0_tier1_3", u: 0.828, v: 0.622, team: 0, kind: "guardian", lane: "green" },
    // Mid-Boss
    { key: "mid_boss", u: 0.500, v: 0.500, team: null, kind: "midboss" },
  ];

  // Color palettes
  const PHASE_COLORS = {
    lane: "#4cc38a", // 0 - 10m
    mid: "#e6a83e",  // 10 - 25m
    late: "#e84c56", // 25m+
  };

  const TEAM_COLORS = {
    0: "#e69d3e", // Hidden King
    1: "#59a6ff", // Archmother
    unknown: "#a7b1c2",
  };

  const HERO_PALETTE = [
    "#e85d63", "#59a6ff", "#4cc38a", "#e6a83e", "#b17dff",
    "#ff8c5a", "#4fd1c5", "#f472b6", "#a3e635", "#38bdf8",
    "#fbbf24", "#c084fc", "#fb7185", "#34d399", "#f97316",
  ];

  function getPhaseKey(gameTimeS) {
    if (gameTimeS < 600) return "lane";
    if (gameTimeS < 1500) return "mid";
    return "late";
  }

  function hashColorForHero(heroId) {
    const idx = Math.abs(Number(heroId) || 0) % HERO_PALETTE.length;
    return HERO_PALETTE[idx];
  }

  function getPinColor(death, colorBy) {
    if (colorBy === "phase") return PHASE_COLORS[getPhaseKey(death.gameTimeS)];
    if (colorBy === "team") {
      return death.team === 0
        ? TEAM_COLORS[0]
        : death.team === 1
          ? TEAM_COLORS[1]
          : TEAM_COLORS.unknown;
    }
    if (colorBy === "hero") return hashColorForHero(death.heroId);
    return "#e84c56";
  }

  // Build 256-entry ember colormap LUT for heatmap
  function buildHeatPalette() {
    const lut = new Uint8ClampedArray(256 * 4);
    const stops = [
      { t: 0.0, r: 0, g: 0, b: 0, a: 0 },
      { t: 0.12, r: 85, g: 24, b: 92, a: 90 },
      { t: 0.35, r: 196, g: 40, b: 64, a: 165 },
      { t: 0.65, r: 238, g: 132, b: 44, a: 210 },
      { t: 0.88, r: 252, g: 214, b: 102, a: 235 },
      { t: 1.0, r: 255, g: 249, b: 224, a: 245 },
    ];

    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      let s0 = stops[0];
      let s1 = stops[stops.length - 1];
      for (let j = 0; j < stops.length - 1; j++) {
        if (t >= stops[j].t && t <= stops[j + 1].t) {
          s0 = stops[j];
          s1 = stops[j + 1];
          break;
        }
      }
      const span = s1.t - s0.t || 1;
      const f = (t - s0.t) / span;
      lut[i * 4 + 0] = Math.round(s0.r + (s1.r - s0.r) * f);
      lut[i * 4 + 1] = Math.round(s0.g + (s1.g - s0.g) * f);
      lut[i * 4 + 2] = Math.round(s0.b + (s1.b - s0.b) * f);
      lut[i * 4 + 3] = Math.round(s0.a + (s1.a - s0.a) * f);
    }
    return lut;
  }

  const HEAT_LUT = buildHeatPalette();

  class DeathMapRenderer {
    constructor(canvas, callbacks = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.callbacks = callbacks;

      this.mapImage = null;
      this.mapImageLoaded = false;
      this.mapImageUrl = "";
      this.objectives = null;

      this.deaths = [];
      this.projected = [];

      this.options = {
        displayMode: "pins", // "pins" | "heatmap" | "both"
        colorBy: "phase",    // "phase" | "team" | "hero" | "uniform"
        pinSize: 5,
        pinOpacity: 1.0,
        normalizeTeam: false,
        showKillerLine: true,
        showLanes: true,
        showObjectives: true,
        radius: 10752,
        calScale: 1,
        offsetX: 0,
        offsetY: 0,
      };

      // Viewport camera in CSS pixels
      this.width = 800;
      this.height = 800;
      this.dpr = window.devicePixelRatio || 1;
      this.scale = 1;
      this.tx = 0;
      this.ty = 0;
      this.userMovedCamera = false;

      // Interaction state
      this.isDragging = false;
      this.dragMoved = false;
      this.dragStartX = 0;
      this.dragStartY = 0;
      this.dragOriginTx = 0;
      this.dragOriginTy = 0;

      this.hoveredDeath = null;
      this.selectedDeath = null;

      // Cached offscreen heatmap
      this.heatCanvas = document.createElement("canvas");
      this.heatCanvas.width = 512;
      this.heatCanvas.height = 512;
      this.heatDirty = true;

      this._bindEvents();
      this.resize();
    }

    _bindEvents() {
      const c = this.canvas;

      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16;
        this.zoomAt(mx, my, factor);
      }, { passive: false });

      c.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        this.isDragging = true;
        this.dragMoved = false;
        this.dragStartX = e.clientX;
        this.dragStartY = e.clientY;
        this.dragOriginTx = this.tx;
        this.dragOriginTy = this.ty;
        c.classList.add("dragging");
      });

      window.addEventListener("mousemove", (e) => {
        const rect = c.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        if (this.isDragging) {
          const dx = e.clientX - this.dragStartX;
          const dy = e.clientY - this.dragStartY;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
            this.dragMoved = true;
            this.userMovedCamera = true;
          }
          this.tx = this.dragOriginTx + dx;
          this.ty = this.dragOriginTy + dy;
          this.render();
          return;
        }

        if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height) {
          this._updateHover(sx, sy);
        } else if (this.hoveredDeath) {
          this.hoveredDeath = null;
          c.classList.remove("pointer");
          if (this.callbacks.onHover) this.callbacks.onHover(null, 0, 0);
          this.render();
        }
      });

      window.addEventListener("mouseup", (e) => {
        if (!this.isDragging) return;
        this.isDragging = false;
        c.classList.remove("dragging");

        if (!this.dragMoved) {
          const rect = c.getBoundingClientRect();
          const sx = e.clientX - rect.left;
          const sy = e.clientY - rect.top;
          if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height) {
            const hit = this._hitTest(sx, sy);
            this.selectedDeath = hit ? hit.death : null;
            if (this.callbacks.onSelect) this.callbacks.onSelect(this.selectedDeath);
            this.render();
          }
        }
      });

      c.addEventListener("dblclick", () => {
        this.fitView();
      });

      window.addEventListener("resize", () => this.resize());
    }

    resize() {
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      this.width = Math.max(100, Math.floor(rect.width));
      this.height = Math.max(100, Math.floor(rect.height));
      this.dpr = window.devicePixelRatio || 1;

      this.canvas.width = Math.floor(this.width * this.dpr);
      this.canvas.height = Math.floor(this.height * this.dpr);
      this.canvas.style.width = `${this.width}px`;
      this.canvas.style.height = `${this.height}px`;

      if (!this.userMovedCamera) {
        this.fitView(false);
      } else {
        this.render();
      }
    }

    fitView(redraw = true) {
      const pad = 28;
      const availW = Math.max(64, this.width - pad * 2);
      const availH = Math.max(64, this.height - pad * 2);
      this.scale = Math.min(availW / MAP_SIZE, availH / MAP_SIZE);
      this.tx = (this.width - MAP_SIZE * this.scale) / 2;
      this.ty = (this.height - MAP_SIZE * this.scale) / 2;
      this.userMovedCamera = false;
      if (redraw) this.render();
    }

    zoomAt(screenX, screenY, factor) {
      const minScale = Math.min(this.width, this.height) / (MAP_SIZE * 1.4);
      const maxScale = 8.0;
      const nextScale = Math.max(minScale, Math.min(maxScale, this.scale * factor));
      const worldX = (screenX - this.tx) / this.scale;
      const worldY = (screenY - this.ty) / this.scale;
      this.scale = nextScale;
      this.tx = screenX - worldX * this.scale;
      this.ty = screenY - worldY * this.scale;
      this.userMovedCamera = true;
      this.render();
    }

    zoomByCenter(factor) {
      this.zoomAt(this.width / 2, this.height / 2, factor);
    }

    setMapImage(url) {
      if (!url) {
        this.mapImage = null;
        this.mapImageLoaded = false;
        this.mapImageUrl = "";
        this.render();
        return;
      }
      if (url === this.mapImageUrl && this.mapImageLoaded) return;
      this.mapImageUrl = url;
      this.mapImageLoaded = false;

      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (this.mapImageUrl !== url) return;
        this.mapImage = img;
        this.mapImageLoaded = true;
        this.render();
      };
      img.onerror = () => {
        // Retry without crossOrigin if server omits CORS header on image CDN
        if (img.crossOrigin) {
          const fallbackImg = new Image();
          fallbackImg.onload = () => {
            if (this.mapImageUrl !== url) return;
            this.mapImage = fallbackImg;
            this.mapImageLoaded = true;
            this.render();
          };
          fallbackImg.onerror = () => {
            this.mapImage = null;
            this.mapImageLoaded = false;
            this.render();
          };
          fallbackImg.src = url;
        }
      };
      img.src = url;
    }

    setObjectives(objectives) {
      this.objectives = objectives;
      this.render();
    }

    setOptions(patch) {
      const needsReproject =
        patch.normalizeTeam !== undefined ||
        patch.radius !== undefined ||
        patch.calScale !== undefined ||
        patch.offsetX !== undefined ||
        patch.offsetY !== undefined;
      Object.assign(this.options, patch);
      if (needsReproject) {
        this._reproject();
      }
      if (needsReproject || patch.displayMode !== undefined) {
        this.heatDirty = true;
      }
      this.render();
    }

    setDeaths(deaths) {
      this.deaths = Array.isArray(deaths) ? deaths : [];
      if (
        this.selectedDeath &&
        !this.deaths.some((d) => d.id === this.selectedDeath.id)
      ) {
        this.selectedDeath = null;
        if (this.callbacks.onSelect) this.callbacks.onSelect(null);
      }
      this._reproject();
      this.heatDirty = true;
      this.render();
    }

    setSelectedDeath(death) {
      this.selectedDeath = death;
      this.render();
    }

    worldToMap(x, y, shouldRotate180) {
      const r = this.options.radius || 10752;
      const sc = this.options.calScale || 1;
      const wx = shouldRotate180 ? -x : x;
      const wy = shouldRotate180 ? -y : y;
      const u = 0.5 + ((wx / (2 * r)) * sc);
      const v = 0.5 - ((wy / (2 * r)) * sc);
      return {
        mx: u * MAP_SIZE + (this.options.offsetX || 0),
        my: v * MAP_SIZE + (this.options.offsetY || 0),
      };
    }

    _reproject() {
      const norm = this.options.normalizeTeam;
      this.projected = this.deaths.map((death) => {
        const rot = norm && death.team === 1;
        const pos = this.worldToMap(death.x, death.y, rot);
        const kPos =
          death.killerX != null && death.killerY != null
            ? this.worldToMap(death.killerX, death.killerY, rot)
            : null;
        return {
          death,
          mx: pos.mx,
          my: pos.my,
          kmx: kPos ? kPos.mx : null,
          kmy: kPos ? kPos.my : null,
        };
      });
    }

    _hitTest(screenX, screenY) {
      if (this.options.displayMode === "heatmap") return null;
      const hitRadiusPx = Math.max(9, this.options.pinSize + 5);
      let best = null;
      let bestDistSq = hitRadiusPx * hitRadiusPx;

      // Iterate top-to-bottom (last drawn on top)
      for (let i = this.projected.length - 1; i >= 0; i--) {
        const p = this.projected[i];
        const sx = this.tx + p.mx * this.scale;
        const sy = this.ty + p.my * this.scale;
        const dx = screenX - sx;
        const dy = screenY - sy;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestDistSq) {
          bestDistSq = d2;
          best = p;
        }
      }
      return best;
    }

    _updateHover(sx, sy) {
      const hit = this._hitTest(sx, sy);
      const next = hit ? hit.death : null;
      if (next !== this.hoveredDeath) {
        this.hoveredDeath = next;
        this.canvas.classList.toggle("pointer", Boolean(next));
        this.render();
      }
      if (this.callbacks.onHover) {
        this.callbacks.onHover(next, sx, sy);
      }
    }

    _rebuildHeatmap() {
      const w = this.heatCanvas.width;
      const h = this.heatCanvas.height;
      const hctx = this.heatCanvas.getContext("2d");
      hctx.clearRect(0, 0, w, h);

      if (!this.projected.length) {
        this.heatDirty = false;
        return;
      }

      // Accumulate intensity into alpha channel
      const temp = document.createElement("canvas");
      temp.width = w;
      temp.height = h;
      const tctx = temp.getContext("2d");

      const ratio = w / MAP_SIZE;
      const splatRadius = Math.max(14, Math.min(28, 22));
      const perPointAlpha = Math.max(0.06, Math.min(0.28, 2.2 / Math.sqrt(this.projected.length)));

      for (const p of this.projected) {
        const px = p.mx * ratio;
        const py = p.my * ratio;
        const grad = tctx.createRadialGradient(px, py, 0, px, py, splatRadius);
        grad.addColorStop(0, `rgba(255,255,255,${perPointAlpha})`);
        grad.addColorStop(0.5, `rgba(255,255,255,${perPointAlpha * 0.45})`);
        grad.addColorStop(1, "rgba(255,255,255,0)");
        tctx.fillStyle = grad;
        tctx.beginPath();
        tctx.arc(px, py, splatRadius, 0, Math.PI * 2);
        tctx.fill();
      }

      const imgData = tctx.getImageData(0, 0, w, h);
      const data = imgData.data;

      // Normalize by peak alpha so both 10 deaths and 500 deaths look vivid
      let maxA = 1;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > maxA) maxA = data[i];
      }
      const normFactor = 255 / Math.max(maxA, 48);

      for (let i = 0; i < data.length; i += 4) {
        const rawA = data[i + 3];
        if (rawA === 0) continue;
        const idx = Math.min(255, Math.round(rawA * normFactor));
        data[i + 0] = HEAT_LUT[idx * 4 + 0];
        data[i + 1] = HEAT_LUT[idx * 4 + 1];
        data[i + 2] = HEAT_LUT[idx * 4 + 2];
        data[i + 3] = HEAT_LUT[idx * 4 + 3];
      }

      hctx.putImageData(imgData, 0, 0);
      this.heatDirty = false;
    }

    _drawFallbackSchematic(ctx) {
      // Stylized 3-lane Cursed Apple schematic shown if official minimap image is offline/loading
      const S = MAP_SIZE;
      ctx.save();

      // Background parchment-obsidian plate
      const bg = ctx.createRadialGradient(S / 2, S / 2, 40, S / 2, S / 2, S * 0.65);
      bg.addColorStop(0, "#1c2230");
      bg.addColorStop(1, "#10141c");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, S, S);

      // Subtle tactical grid
      ctx.strokeStyle = "rgba(217, 177, 102, 0.06)";
      ctx.lineWidth = 1;
      for (let g = 64; g < S; g += 64) {
        ctx.beginPath();
        ctx.moveTo(g, 0);
        ctx.lineTo(g, S);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, g);
        ctx.lineTo(S, g);
        ctx.stroke();
      }

      // Outer border
      ctx.strokeStyle = "rgba(217, 177, 102, 0.22)";
      ctx.lineWidth = 2;
      ctx.strokeRect(20, 20, S - 40, S - 40);

      // 3 Lanes: Greenwich (Green - West), Broadway (Blue - Center), York (Yellow - East)
      const drawLane = (pts, color) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 16;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.stroke();
        ctx.restore();
      };

      drawLane([[S * 0.5, S * 0.13], [S * 0.22, S * 0.28], [S * 0.19, S * 0.5], [S * 0.22, S * 0.72], [S * 0.5, S * 0.87]], "rgba(76, 195, 138, 0.24)");
      drawLane([[S * 0.5, S * 0.13], [S * 0.5, S * 0.87]], "rgba(89, 166, 255, 0.24)");
      drawLane([[S * 0.5, S * 0.13], [S * 0.78, S * 0.28], [S * 0.81, S * 0.5], [S * 0.78, S * 0.72], [S * 0.5, S * 0.87]], "rgba(230, 178, 62, 0.24)");

      // Mid-Boss temple ring
      ctx.strokeStyle = "rgba(217, 177, 102, 0.32)";
      ctx.fillStyle = "rgba(217, 177, 102, 0.07)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(S / 2, S / 2, 54, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Bases (Sapphire top, Amber bottom)
      const drawBase = (y, label, color) => {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(S / 2, y, 52, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = "600 18px Segoe UI, sans-serif";
        ctx.fillStyle = "rgba(236, 231, 220, 0.75)";
        ctx.textAlign = "center";
        ctx.fillText(label, S / 2, y + 6);
      };

      drawBase(S * 0.12, this.options.normalizeTeam ? "ENEMY BASE" : "ARCHMOTHER", "rgba(89, 166, 255, 0.22)");
      drawBase(S * 0.88, this.options.normalizeTeam ? "YOUR BASE" : "HIDDEN KING", "rgba(230, 157, 62, 0.22)");

      ctx.font = "600 14px Segoe UI, sans-serif";
      ctx.fillStyle = "rgba(217, 177, 102, 0.65)";
      ctx.textAlign = "center";
      ctx.fillText("MID-BOSS", S / 2, S / 2 + 5);
      ctx.fillStyle = "rgba(76, 195, 138, 0.65)";
      ctx.fillText("GREENWICH", S * 0.19, S * 0.5 - 20);
      ctx.fillStyle = "rgba(230, 178, 62, 0.65)";
      ctx.fillText("YORK", S * 0.81, S * 0.5 - 20);

      ctx.restore();
    }

    _drawSmoothPath(ctx, pts) {
      if (pts.length < 2) return;
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * MAP_SIZE, pts[0][1] * MAP_SIZE);
      for (let i = 1; i < pts.length - 1; i++) {
        const cx = pts[i][0] * MAP_SIZE;
        const cy = pts[i][1] * MAP_SIZE;
        const nx = (pts[i][0] + pts[i + 1][0]) * 0.5 * MAP_SIZE;
        const ny = (pts[i][1] + pts[i + 1][1]) * 0.5 * MAP_SIZE;
        ctx.quadraticCurveTo(cx, cy, nx, ny);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0] * MAP_SIZE, last[1] * MAP_SIZE);
      ctx.stroke();
    }

    _drawLaneOverlay(ctx) {
      if (!this.options.showLanes) return;
      const S = MAP_SIZE;
      ctx.save();

      // Subtle base glows (Archmother top, Hidden King bottom)
      const drawBaseGlow = (u, v, color, label) => {
        const x = u * S;
        const y = v * S;
        const grad = ctx.createRadialGradient(x, y, 6, x, y, 78);
        grad.addColorStop(0, color);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, 78, 0, Math.PI * 2);
        ctx.fill();

        ctx.font = "700 13px Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgba(236, 231, 220, 0.78)";
        ctx.strokeStyle = "rgba(10, 12, 18, 0.85)";
        ctx.lineWidth = 3.5;
        ctx.strokeText(label, x, y - 34);
        ctx.fillText(label, x, y - 34);
      };

      drawBaseGlow(
        0.560,
        0.105,
        "rgba(89, 166, 255, 0.24)",
        this.options.normalizeTeam ? "ENEMY BASE" : "ARCHMOTHER"
      );
      drawBaseGlow(
        0.440,
        0.895,
        "rgba(230, 157, 62, 0.24)",
        this.options.normalizeTeam ? "YOUR BASE" : "HIDDEN KING"
      );

      // Draw each of the 3 lanes (glow + crisp zipline line + pill label)
      for (const lane of Object.values(LANE_PATHS)) {
        // Soft lane glow
        ctx.strokeStyle = lane.glow;
        ctx.lineWidth = 14;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        this._drawSmoothPath(ctx, lane.pts);

        // Crisp center zipline rail
        ctx.strokeStyle = lane.color;
        ctx.globalAlpha = 0.78;
        ctx.lineWidth = 3.2;
        this._drawSmoothPath(ctx, lane.pts);
        ctx.globalAlpha = 1;

        // Lane name pill
        const lx = lane.labelPos[0] * S;
        const ly = lane.labelPos[1] * S;
        ctx.font = "700 11px Segoe UI, sans-serif";
        const tw = ctx.measureText(lane.name).width;
        const pw = tw + 14;
        const ph = 20;

        ctx.fillStyle = "rgba(12, 15, 22, 0.86)";
        ctx.strokeStyle = lane.color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.roundRect(lx - pw / 2, ly - ph / 2, pw, ph, 10);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = lane.color;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(lane.name, lx, ly + 0.5);
      }

      ctx.restore();
    }

    _drawObjectiveSymbol(ctx, mx, my, kind, team, scale) {
      const inv = 1 / Math.pow(scale, 0.55);
      const fill =
        kind === "midboss"
          ? "#d9b166"
          : team === 0
            ? "#e69d3e"
            : team === 1
              ? "#59a6ff"
              : "#c7d0e0";

      ctx.save();
      ctx.strokeStyle = "#0a0c12";
      ctx.lineWidth = 2.2 * inv;
      ctx.fillStyle = fill;

      if (kind === "core") {
        // Hexagon Patron marker
        const r = 10 * inv;
        ctx.beginPath();
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI / 3) * i - Math.PI / 6;
          const px = mx + Math.cos(a) * r;
          const py = my + Math.sin(a) * r;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (kind === "walker") {
        // Diamond Walker marker
        const r = 7.5 * inv;
        ctx.beginPath();
        ctx.moveTo(mx, my - r);
        ctx.lineTo(mx + r, my);
        ctx.lineTo(mx, my + r);
        ctx.lineTo(mx - r, my);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (kind === "midboss") {
        // Ringed Mid-Boss emblem
        const r = 11 * inv;
        ctx.fillStyle = "rgba(12, 15, 22, 0.85)";
        ctx.strokeStyle = "#d9b166";
        ctx.lineWidth = 2 * inv;
        ctx.beginPath();
        ctx.arc(mx, my, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.font = `700 ${Math.round(9.5 * inv)}px Segoe UI, sans-serif`;
        ctx.fillStyle = "#f2d28b";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("MID", mx, my + 0.5);
      } else {
        // Circle Guardian / Shrine marker
        const r = 5.5 * inv;
        ctx.beginPath();
        ctx.arc(mx, my, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    _drawObjectives(ctx, scale = this.scale) {
      if (!this.options.showObjectives) return;
      ctx.save();

      const hasApiObjectives =
        this.objectives &&
        typeof this.objectives === "object" &&
        Object.keys(this.objectives).length > 0;

      if (hasApiObjectives) {
        for (const [key, pos] of Object.entries(this.objectives)) {
          if (!pos || typeof pos !== "object") continue;
          let mx, my;
          if (pos.left_relative != null && pos.top_relative != null) {
            mx = Number(pos.left_relative) * MAP_SIZE + (this.options.offsetX || 0);
            my = Number(pos.top_relative) * MAP_SIZE + (this.options.offsetY || 0);
          } else if (pos.x != null && pos.y != null) {
            const x = Number(pos.x);
            const y = Number(pos.y);
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            const p = this.worldToMap(x, y, false);
            mx = p.mx;
            my = p.my;
          } else {
            continue;
          }
          const lower = key.toLowerCase();
          const team = lower.includes("team0") ? 0 : lower.includes("team1") ? 1 : null;
          const kind = lower.includes("core") || lower.includes("titan")
            ? "core"
            : lower.includes("tier2") || lower.includes("walker")
              ? "walker"
              : lower.includes("mid")
                ? "midboss"
                : "guardian";
          this._drawObjectiveSymbol(ctx, mx, my, kind, team, scale);
        }
      } else {
        for (const obj of FALLBACK_OBJECTIVES) {
          this._drawObjectiveSymbol(
            ctx,
            obj.u * MAP_SIZE,
            obj.v * MAP_SIZE,
            obj.kind,
            obj.team,
            scale
          );
        }
      }
      ctx.restore();
    }

    _drawKillerVector(ctx, proj, scale) {
      if (!this.options.showKillerLine) return;
      if (proj.kmx == null || proj.kmy == null) return;

      ctx.save();
      ctx.strokeStyle = "rgba(255, 226, 154, 0.92)";
      ctx.lineWidth = 2.2 / scale;
      ctx.setLineDash([6 / scale, 4 / scale]);
      ctx.beginPath();
      ctx.moveTo(proj.kmx, proj.kmy);
      ctx.lineTo(proj.mx, proj.my);
      ctx.stroke();
      ctx.setLineDash([]);

      // Small killer origin crosshair
      const r = 6 / scale;
      ctx.strokeStyle = "#ff6b72";
      ctx.lineWidth = 2 / scale;
      ctx.beginPath();
      ctx.arc(proj.kmx, proj.kmy, r, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(proj.kmx - r * 1.4, proj.kmy);
      ctx.lineTo(proj.kmx + r * 1.4, proj.kmy);
      ctx.moveTo(proj.kmx, proj.kmy - r * 1.4);
      ctx.lineTo(proj.kmx, proj.kmy + r * 1.4);
      ctx.stroke();
      ctx.restore();
    }

    _drawPins(ctx, scale) {
      const { colorBy, pinSize, pinOpacity } = this.options;
      // Keep pins readable when zooming in, without becoming gigantic
      const r = pinSize / Math.pow(scale, 0.65);
      const borderW = Math.max(1.2 / scale, r * 0.28);

      let hoveredProj = null;
      let selectedProj = null;

      ctx.save();
      ctx.globalAlpha = pinOpacity;

      for (const p of this.projected) {
        if (this.hoveredDeath && p.death.id === this.hoveredDeath.id) {
          hoveredProj = p;
          continue;
        }
        if (this.selectedDeath && p.death.id === this.selectedDeath.id) {
          selectedProj = p;
          continue;
        }

        const color = getPinColor(p.death, colorBy);
        ctx.fillStyle = color;
        ctx.strokeStyle = "rgba(10, 12, 18, 0.92)";
        ctx.lineWidth = borderW;

        ctx.beginPath();
        ctx.arc(p.mx, p.my, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Crisp inner glint
        ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
        ctx.beginPath();
        ctx.arc(p.mx - r * 0.25, p.my - r * 0.25, r * 0.25, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // Draw killer vectors behind highlighted pins
      if (selectedProj) this._drawKillerVector(ctx, selectedProj, scale);
      if (hoveredProj && hoveredProj !== selectedProj) {
        this._drawKillerVector(ctx, hoveredProj, scale);
      }

      // Draw highlighted pins on top
      const drawHighlight = (p, isSelected) => {
        const color = getPinColor(p.death, colorBy);
        const hr = r * (isSelected ? 1.55 : 1.45);
        ctx.save();
        ctx.fillStyle = isSelected ? "rgba(217, 177, 102, 0.35)" : "rgba(255, 255, 255, 0.24)";
        ctx.beginPath();
        ctx.arc(p.mx, p.my, hr * 1.65, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = color;
        ctx.strokeStyle = isSelected ? "#ffe39a" : "#ffffff";
        ctx.lineWidth = 2.4 / scale;
        ctx.beginPath();
        ctx.arc(p.mx, p.my, hr, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      };

      if (selectedProj) drawHighlight(selectedProj, true);
      if (hoveredProj && hoveredProj !== selectedProj) drawHighlight(hoveredProj, false);
    }

    render() {
      const ctx = this.ctx;
      ctx.save();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.width, this.height);

      // Apply camera transform
      ctx.translate(this.tx, this.ty);
      ctx.scale(this.scale, this.scale);

      // 1. Map base image or fallback schematic
      if (this.mapImage && this.mapImageLoaded) {
        ctx.drawImage(this.mapImage, 0, 0, MAP_SIZE, MAP_SIZE);
        // 1b. Crisp lane lines & callouts overlay (when enabled)
        this._drawLaneOverlay(ctx);
      } else {
        this._drawFallbackSchematic(ctx);
      }

      // 2. Objective / lane markers
      this._drawObjectives(ctx, this.scale);

      // 3. Heatmap layer
      if (this.options.displayMode === "heatmap" || this.options.displayMode === "both") {
        if (this.heatDirty) this._rebuildHeatmap();
        ctx.drawImage(this.heatCanvas, 0, 0, MAP_SIZE, MAP_SIZE);
      }

      // 4. Static pins layer
      if (this.options.displayMode === "pins" || this.options.displayMode === "both") {
        this._drawPins(ctx, this.scale);
      }

      ctx.restore();
    }

    /**
     * Renders a crisp 1024x1024 export snapshot and returns a PNG data URL.
     */
    exportPngDataUrl(caption) {
      const out = document.createElement("canvas");
      out.width = MAP_SIZE;
      out.height = MAP_SIZE;
      const ctx = out.getContext("2d");

      ctx.fillStyle = "#0c0e13";
      ctx.fillRect(0, 0, MAP_SIZE, MAP_SIZE);

      if (this.mapImage && this.mapImageLoaded) {
        ctx.drawImage(this.mapImage, 0, 0, MAP_SIZE, MAP_SIZE);
        this._drawLaneOverlay(ctx);
      } else {
        this._drawFallbackSchematic(ctx);
      }

      this._drawObjectives(ctx, 1);

      if (this.options.displayMode === "heatmap" || this.options.displayMode === "both") {
        if (this.heatDirty) this._rebuildHeatmap();
        ctx.drawImage(this.heatCanvas, 0, 0, MAP_SIZE, MAP_SIZE);
      }

      if (this.options.displayMode === "pins" || this.options.displayMode === "both") {
        this._drawPins(ctx, 1);
      }

      if (caption) {
        ctx.fillStyle = "rgba(12, 14, 19, 0.78)";
        ctx.fillRect(14, MAP_SIZE - 44, MAP_SIZE - 28, 30);
        ctx.font = "600 14px Segoe UI, sans-serif";
        ctx.fillStyle = "#e8d6a8";
        ctx.textAlign = "left";
        ctx.fillText(caption, 24, MAP_SIZE - 24);
      }

      return out.toDataURL("image/png");
    }
  }

  global.DeathMapRenderer = DeathMapRenderer;
  global.DeadlockColors = {
    PHASE_COLORS,
    TEAM_COLORS,
    getPinColor,
    getPhaseKey,
    hashColorForHero,
  };
})(window);
