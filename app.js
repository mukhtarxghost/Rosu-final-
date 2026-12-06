(() => {
  'use strict';

  const SEQ1_COUNT = 190;
  const SEQ2_COUNT = 238;
  const SEQ6_COUNT = 238;
  const SEQ7_COUNT = 238;
  const SEQ2_START = SEQ1_COUNT;
  const SEQ6_START = SEQ1_COUNT + SEQ2_COUNT;
  const SEQ7_START = SEQ1_COUNT + SEQ2_COUNT + SEQ6_COUNT;
  const TOTAL_FRAMES = SEQ1_COUNT + SEQ2_COUNT + SEQ6_COUNT + SEQ7_COUNT;

  const SOURCE_WIDTH = 1280;
  const SOURCE_HEIGHT = 720;
  // Crop outer 10px top/bottom uniformly to remove Seq 1 letterbox bar cleanly
  const SRC_CROP_Y = 10;
  const SRC_CROP_H = SOURCE_HEIGHT - SRC_CROP_Y * 2;
  const BG_COLOR = '#f3f3f1';

  // Damping & rendering tuning
  // Keep native wheel/trackpad scrolling responsive while letting the canvas
  // absorb small event-to-frame timing differences (about 33 ms time constant).
  const SMOOTHING_LAMBDA = 30;
  const SNAP_EPSILON = 0.00003;
  const BLEND_THRESHOLD = 0.02;
  const MAX_CANVAS_DPR = 1.5;

  // Intelligent preloading & memory-tiered bounded caches
  const HIGH_MEM_DEVICE = !navigator.deviceMemory || navigator.deviceMemory >= 8;
  const MAX_FETCH_CONCURRENCY = 8;
  const MAX_DECODE_CONCURRENCY = HIGH_MEM_DEVICE ? 4 : 3;
  const DECODE_WINDOW_FORWARD = HIGH_MEM_DEVICE ? 84 : 60;
  const DECODE_WINDOW_TRAIL = HIGH_MEM_DEVICE ? 36 : 24;
  // A 1280x720 decoded RGBA frame can occupy ~3.5 MiB. Keep the decoded
  // working set deliberately small; encoded blobs are cheaper but still bounded.
  const MAX_DECODED_BITMAPS = HIGH_MEM_DEVICE ? 56 : 36;
  const MAX_CACHED_BLOBS = HIGH_MEM_DEVICE ? 256 : 160;

  const timelineEl = document.getElementById('experience-timeline');
  const siteHeader = document.getElementById('site-header');
  const canvas = document.getElementById('cinema-canvas');
  const stageContainer = canvas.parentElement;
  const ctx = canvas.getContext('2d', { alpha: false });
  const { gsap, ScrollTrigger } = window;

  gsap.registerPlugin(ScrollTrigger);

  const scrimLeft = document.getElementById('scrim-left');
  const scrimRight = document.getElementById('scrim-right');
  const scrimRegional = document.getElementById('scrim-regional');
  const railFill = document.getElementById('chapter-rail-fill');
  const railDots = Array.from(document.querySelectorAll('.chapter-dot'));
  const navStageLinks = Array.from(document.querySelectorAll('[data-nav-stage]'));

  const stagePanels = [
    {
      el: document.getElementById('stage-hero'),
      inStart: 0,
      inEnd: 0,
      outStart: 0.04,
      outEnd: 0.09,
      scrim: 'left',
      hasBackdrop: false,
    },
    {
      el: document.getElementById('stage-solution'),
      inStart: 0.11,
      inEnd: 0.17,
      outStart: 0.25,
      outEnd: 0.3,
      scrim: 'left',
      hasBackdrop: false,
    },
    {
      el: document.getElementById('stage-capabilities'),
      inStart: 0.28,
      inEnd: 0.36,
      outStart: 0.46,
      outEnd: 0.51,
      scrim: 'right',
      hasBackdrop: false,
    },
    {
      el: document.getElementById('stage-regional'),
      inStart: 0.52,
      inEnd: 0.6,
      outStart: 0.75,
      outEnd: 0.8,
      scrim: 'regional',
      hasBackdrop: false,
    },
    {
      el: document.getElementById('stage-insights'),
      inStart: 0.81,
      inEnd: 0.89,
      outStart: 1,
      outEnd: 1,
      scrim: 'none',
      hasBackdrop: true,
    },
  ].map((panel) => ({
    ...panel,
    items: panel.el ? Array.from(panel.el.querySelectorAll('.stagger-item')) : [],
  }));

  // 5-chapter camera pacing: smooth transitions + settled reading holds
  const CAMERA_KEYFRAMES = [
    { p: 0.0, f: 0, hold: true },
    { p: 0.04, f: 4, hold: false },
    { p: 0.15, f: 195, hold: true },
    { p: 0.25, f: 208, hold: false },
    { p: 0.37, f: SEQ6_START - 1, hold: true },
    { p: 0.46, f: SEQ6_START - 1, hold: false },
    { p: 0.61, f: SEQ7_START - 1, hold: true },
    { p: 0.75, f: SEQ7_START - 1, hold: false },
    { p: 0.88, f: TOTAL_FRAMES - 1, hold: true },
    { p: 1.0, f: TOTAL_FRAMES - 1, hold: true },
  ];

  const frameUrls = [
    ...Array.from({ length: SEQ1_COUNT }, (_, i) =>
      `frames/frame_${String(i + 1).padStart(4, '0')}.webp`
    ),
    ...Array.from({ length: SEQ2_COUNT }, (_, i) =>
      `frames_seq2/optimized/frame-${String(i + 1).padStart(3, '0')}.webp`
    ),
    ...Array.from({ length: SEQ6_COUNT }, (_, i) =>
      `frames_seq6/optimized/frame-${String(i + 1).padStart(3, '0')}.webp`
    ),
    ...Array.from({ length: SEQ7_COUNT }, (_, i) =>
      `frames_seq7/optimized/frame-${String(i + 1).padStart(3, '0')}.webp`
    ),
  ];

  const blobs = new Map();
  const fetching = new Set();
  const decoding = new Set();
  const bitmaps = new Map();

  let activeFetches = 0;
  let activeDecodes = 0;

  let targetProgress = 0;
  let currentProgress = 0;
  let scrollDirection = 1;
  let timelineTrigger = null;
  let lastPumpCenter = -999;
  let lastPumpDir = 0;
  let lastDrawnFrameIdx = -1;
  let globalSkeletonBuilt = false;
  let lastIsScrolled = false;
  let lastDominantIdx = -1;
  let lastScrimLeft = -1;
  let lastScrimRight = -1;
  let lastScrimRegional = -1;
  let lastRailPct = -1;
  let rafId = null;
  let lastTimestamp = 0;
  let needsDraw = true;
  let cachedDrawRect = null;
  let lastRenderKey = '';
  let lastUiKey = '';

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function smoothstep(edge0, edge1, x) {
    if (edge0 === edge1) return 1;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function getScrollProgress() {
    return timelineTrigger ? timelineTrigger.progress : 0;
  }

  function scrollToProgress(progress) {
    if (!timelineTrigger) return;
    const targetTop = Math.round(
      timelineTrigger.start + clamp(progress, 0, 1) * (timelineTrigger.end - timelineTrigger.start)
    );
    window.scrollTo({ top: targetTop, behavior: 'smooth' });
  }

  function syncTimelineProgress(progress, updateDirection = true) {
    const nextProgress = clamp(progress, 0, 1);
    const delta = nextProgress - targetProgress;
    if (updateDirection && Math.abs(delta) > 0.0001) {
      scrollDirection = delta > 0 ? 1 : -1;
    }
    targetProgress = nextProgress;

    const center = getActiveCenterIndex();
    if (Math.abs(center - lastPumpCenter) >= 2 || scrollDirection !== lastPumpDir) {
      lastPumpCenter = center;
      lastPumpDir = scrollDirection;
      pumpQueues();
    }
    scheduleTick();
  }

  function createTimelineTrigger() {
    timelineTrigger = ScrollTrigger.create({
      trigger: timelineEl,
      start: 'top top',
      end: 'bottom bottom',
      pin: timelineEl.querySelector('.cinema-viewport'),
      pinSpacing: false,
      anticipatePin: 1,
      invalidateOnRefresh: true,
      onUpdate: (self) => {
        if (self.direction) scrollDirection = self.direction;
        syncTimelineProgress(self.progress, false);
      },
      onRefresh: (self) => syncTimelineProgress(self.progress, false),
    });
    ScrollTrigger.refresh();
  }

  function progressToFrame(progress) {
    const p = clamp(progress, 0, 1);
    for (let i = 0; i < CAMERA_KEYFRAMES.length - 1; i++) {
      const a = CAMERA_KEYFRAMES[i];
      const b = CAMERA_KEYFRAMES[i + 1];
      if (p <= b.p) {
        if (a.f === b.f || b.p === a.p) return a.f;
        const lin = clamp((p - a.p) / (b.p - a.p), 0, 1);
        // Blend linear with smoothstep on transitions so wheel motion responds on frame 1 without dead zones
        const t = a.hold ? lin : lin * 0.65 + lin * lin * (3 - 2 * lin) * 0.35;
        return a.f + (b.f - a.f) * t;
      }
    }
    return TOTAL_FRAMES - 1;
  }

  function getActiveCenterIndex() {
    return Math.round(progressToFrame(targetProgress));
  }

  function buildPriorityIndices(centerIndex, radiusBack, radiusAhead) {
    const seen = new Uint8Array(TOTAL_FRAMES);
    const result = [];

    const push = (idx) => {
      if (idx >= 0 && idx < TOTAL_FRAMES && !seen[idx]) {
        seen[idx] = 1;
        result.push(idx);
      }
    };

    // Tier 1: Exact center + immediate neighbors in direction of travel
    push(centerIndex);
    const dir = scrollDirection >= 0 ? 1 : -1;
    for (let i = 1; i <= 4; i++) {
      push(centerIndex + dir * i);
      push(centerIndex - dir * i);
    }

    // Tier 2: Progressive stride-4 skeleton ahead & behind so rapid scrubs never hit barren gaps
    const maxRadius = Math.max(radiusBack, radiusAhead);
    for (let offset = 6; offset <= maxRadius; offset += 4) {
      if (dir > 0) {
        if (offset <= radiusAhead) push(centerIndex + offset);
        if (offset <= radiusBack) push(centerIndex - offset);
      } else {
        if (offset <= radiusBack) push(centerIndex - offset);
        if (offset <= radiusAhead) push(centerIndex + offset);
      }
    }

    // Tier 3: Tight infill inside active neighborhood
    for (let offset = 5; offset <= maxRadius; offset++) {
      if (dir > 0) {
        if (offset <= radiusAhead) push(centerIndex + offset);
        if (offset <= radiusBack) push(centerIndex - offset);
      } else {
        if (offset <= radiusBack) push(centerIndex - offset);
        if (offset <= radiusAhead) push(centerIndex + offset);
      }
    }

    // Tier 4: Keep a sparse global skeleton for chapter jumps and reverse playback.
    for (let i = 0; i < TOTAL_FRAMES; i += 16) push(i);
    return result;
  }

  function isProtectedFrame(idx, centerIndex, displayedCenter) {
    return (
      idx === 0 ||
      idx === SEQ2_START - 1 ||
      idx === SEQ2_START ||
      idx === SEQ6_START - 1 ||
      idx === SEQ6_START ||
      idx === SEQ7_START - 1 ||
      idx === SEQ7_START ||
      idx === TOTAL_FRAMES - 1 ||
      Math.abs(idx - centerIndex) <= (HIGH_MEM_DEVICE ? 12 : 8) ||
      Math.abs(idx - displayedCenter) <= (HIGH_MEM_DEVICE ? 6 : 4)
    );
  }

  function evictFarBitmaps(centerIndex) {
    if (bitmaps.size <= MAX_DECODED_BITMAPS + 6) return;

    const displayedCenter = Math.round(progressToFrame(currentProgress));
    const overflow = bitmaps.size - MAX_DECODED_BITMAPS;
    let evicted = 0;

    // Linear scan in directional far-distance bucket avoids array sorting GC spikes
    const candidates = [];
    for (const idx of bitmaps.keys()) {
      if (isProtectedFrame(idx, centerIndex, displayedCenter)) continue;
      const dist = idx - centerIndex;
      const weightedDist =
        (scrollDirection > 0 && dist < 0) || (scrollDirection < 0 && dist > 0)
          ? Math.abs(dist) * 1.4
          : Math.abs(dist);
      candidates.push(idx, weightedDist);
    }

    // Evict farthest entries iteratively without sorting entire array when small overflow
    while (evicted < overflow && candidates.length >= 2) {
      let maxPos = 0;
      for (let i = 2; i < candidates.length; i += 2) {
        if (candidates[i + 1] > candidates[maxPos + 1]) {
          maxPos = i;
        }
      }
      const victimIdx = candidates[maxPos];
      candidates[maxPos] = candidates[candidates.length - 2];
      candidates[maxPos + 1] = candidates[candidates.length - 1];
      candidates.length -= 2;

      const bmp = bitmaps.get(victimIdx);
      bitmaps.delete(victimIdx);
      if (bmp && typeof bmp.close === 'function') {
        bmp.close();
      }
      evicted++;
    }
  }

  function evictFarBlobs(centerIndex) {
    if (blobs.size <= MAX_CACHED_BLOBS + 12) return;

    const displayedCenter = Math.round(progressToFrame(currentProgress));
    let remainingOverflow = blobs.size - MAX_CACHED_BLOBS;
    for (const idx of blobs.keys()) {
      if (remainingOverflow <= 0) break;
      if (!isProtectedFrame(idx, centerIndex, displayedCenter) && Math.abs(idx - centerIndex) > 135) {
        blobs.delete(idx);
        remainingOverflow--;
      }
    }
  }

  const BITMAP_OPTS = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

  function decodeBlobFast(blob) {
    if (typeof createImageBitmap !== 'function') {
      return loadFallbackImage(blob);
    }
    return createImageBitmap(blob, BITMAP_OPTS).catch(() => createImageBitmap(blob));
  }

  async function decodeFrame(index) {
    if (bitmaps.has(index) || decoding.has(index)) return;
    const blob = blobs.get(index);
    if (!blob) return;

    decoding.add(index);
    activeDecodes++;

    try {
      const bmp = await decodeBlobFast(blob);
      bitmaps.set(index, bmp);
      evictFarBitmaps(getActiveCenterIndex());

      const displayedCenter = Math.round(progressToFrame(currentProgress));
      const improvedNearest =
        lastDrawnFrameIdx < 0 ||
        Math.abs(index - displayedCenter) < Math.abs(lastDrawnFrameIdx - displayedCenter);
      if (improvedNearest || Math.abs(index - displayedCenter) <= 5 || !lastRenderKey) {
        needsDraw = true;
        scheduleTick();
      }
    } catch (_) {
      // Fallback nearest frame preserves continuity
    } finally {
      decoding.delete(index);
      activeDecodes--;
      pumpQueues();
    }
  }

  function loadFallbackImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  async function fetchFrame(index) {
    if (blobs.has(index) || fetching.has(index)) return;

    fetching.add(index);
    activeFetches++;

    try {
      const response = await fetch(frameUrls[index], { cache: 'force-cache' });
      if (!response.ok) return;
      blobs.set(index, await response.blob());
      evictFarBlobs(getActiveCenterIndex());
      // Queue immediate decode when close to viewport before next pump
      const center = getActiveCenterIndex();
      if (Math.abs(index - center) <= 14 && activeDecodes < MAX_DECODE_CONCURRENCY) {
        decodeFrame(index);
      }
    } catch (_) {
      // Retried on subsequent queue pumps if needed
    } finally {
      fetching.delete(index);
      activeFetches--;
      pumpQueues();
    }
  }

  function pumpQueues() {
    const center = getActiveCenterIndex();
    const aheadWin = scrollDirection >= 0 ? DECODE_WINDOW_FORWARD : DECODE_WINDOW_TRAIL;
    const backWin = scrollDirection >= 0 ? DECODE_WINDOW_TRAIL : DECODE_WINDOW_FORWARD;

    if (activeDecodes < MAX_DECODE_CONCURRENCY) {
      const decodeOrder = buildPriorityIndices(center, backWin, aheadWin);
      for (const idx of decodeOrder) {
        if (activeDecodes >= MAX_DECODE_CONCURRENCY) break;
        if (blobs.has(idx) && !bitmaps.has(idx) && !decoding.has(idx)) {
          decodeFrame(idx);
        }
      }
    }

    if (activeFetches < MAX_FETCH_CONCURRENCY && blobs.size < TOTAL_FRAMES) {
      const fetchBack = scrollDirection >= 0 ? 44 : 120;
      const fetchAhead = scrollDirection >= 0 ? 120 : 44;
      const fetchOrder = buildPriorityIndices(center, fetchBack, fetchAhead);
      // Fill the nearby window first. The global skeleton is already included
      // by the priority builder; never append the whole sequence as a backlog.
      for (const idx of fetchOrder) {
        if (activeFetches >= MAX_FETCH_CONCURRENCY) break;
        if (!blobs.has(idx) && !fetching.has(idx)) {
          fetchFrame(idx);
        }
      }
    }
  }

  function findNearestBracket(framePos, maxDist) {
    const floorIdx = Math.floor(framePos);
    const ceilIdx = Math.min(TOTAL_FRAMES - 1, floorIdx + 1);
    let leftIdx = -1;
    let rightIdx = -1;

    for (let d = 0; d <= maxDist; d++) {
      if (leftIdx < 0 && floorIdx - d >= 0 && bitmaps.has(floorIdx - d)) {
        leftIdx = floorIdx - d;
      }
      if (rightIdx < 0 && ceilIdx + d < TOTAL_FRAMES && bitmaps.has(ceilIdx + d)) {
        rightIdx = ceilIdx + d;
      }
      if (leftIdx >= 0 && rightIdx >= 0) break;
    }

    return { leftIdx, rightIdx };
  }

  function findNearestBitmap(targetIdx, maxDistance = 32) {
    if (bitmaps.has(targetIdx)) {
      return { idx: targetIdx, bmp: bitmaps.get(targetIdx) };
    }
    for (let offset = 1; offset <= maxDistance; offset++) {
      const prev = targetIdx - offset;
      if (prev >= 0 && bitmaps.has(prev)) {
        return { idx: prev, bmp: bitmaps.get(prev) };
      }
      const next = targetIdx + offset;
      if (next < TOTAL_FRAMES && bitmaps.has(next)) {
        return { idx: next, bmp: bitmaps.get(next) };
      }
    }
    return null;
  }

  function getDrawRect(w, h) {
    const aspect = w / h;
    if (aspect >= 1.25) {
      // Cover full viewport cleanly while preserving exact 1280:700 aspect ratio
      const scale = Math.max(w / SOURCE_WIDTH, h / SRC_CROP_H);
      const dw = SOURCE_WIDTH * scale;
      const dh = SRC_CROP_H * scale;
      const dx = (w - dw) * 0.55;
      const dy = (h - dh) * 0.5;
      return { dx, dy, dw, dh };
    }

    // Narrow/portrait screens: contain near bottom so architecture remains uncropped
    const scale = Math.min(w / SOURCE_WIDTH, h / SRC_CROP_H);
    const dw = SOURCE_WIDTH * scale;
    const dh = SRC_CROP_H * scale;
    const dx = (w - dw) * 0.5;
    const dy = h - dh;
    return { dx, dy, dw, dh };
  }

  function drawBitmap(bmp, w, h, rect) {
    ctx.drawImage(
      bmp,
      0,
      SRC_CROP_Y,
      SOURCE_WIDTH,
      SRC_CROP_H,
      rect.dx,
      rect.dy,
      rect.dw,
      rect.dh
    );
  }

  function renderFrame(progress) {
    const w = canvas.width;
    const h = canvas.height;
    if (w === 0 || h === 0) return;

    const framePos = progressToFrame(progress);
    const lowerIdx = Math.floor(framePos);
    const upperIdx = Math.min(TOTAL_FRAMES - 1, lowerIdx + 1);
    const blend = framePos - lowerIdx;

    const exactLower = bitmaps.get(lowerIdx) || null;
    const exactUpper = bitmaps.get(upperIdx) || null;
    const rect = cachedDrawRect || getDrawRect(w, h);

    if (exactLower && exactUpper && lowerIdx !== upperIdx && blend > BLEND_THRESHOLD) {
      const blendStep = Math.round(blend * 32);
      const key = `${lowerIdx}:${upperIdx}:${blendStep}:${w}x${h}`;
      if (!needsDraw && key === lastRenderKey) return;

      if (rect.dy > 0) {
        ctx.fillStyle = BG_COLOR;
        ctx.fillRect(0, 0, w, h);
      }

      if (blendStep >= 32) {
        ctx.globalAlpha = 1;
        drawBitmap(exactUpper, w, h, rect);
      } else {
        ctx.globalAlpha = 1;
        drawBitmap(exactLower, w, h, rect);
        if (blendStep > 0) {
          ctx.globalAlpha = blendStep / 32;
          drawBitmap(exactUpper, w, h, rect);
        }
      }
      ctx.globalAlpha = 1;

      lastDrawnFrameIdx = lowerIdx;
      lastRenderKey = key;
      needsDraw = false;
      return;
    }

    if (!exactLower || !exactUpper) {
      const bracket = findNearestBracket(framePos, 10);
      if (bracket.leftIdx >= 0 && bracket.rightIdx > bracket.leftIdx) {
        const span = bracket.rightIdx - bracket.leftIdx;
        const bBlend = clamp((framePos - bracket.leftIdx) / span, 0, 1);
        const blendStep = Math.round(bBlend * 32);
        const key = `${bracket.leftIdx}:${bracket.rightIdx}:${blendStep}:${w}x${h}`;
        if (!needsDraw && key === lastRenderKey) return;

        if (rect.dy > 0) {
          ctx.fillStyle = BG_COLOR;
          ctx.fillRect(0, 0, w, h);
        }

        if (blendStep >= 32) {
          ctx.globalAlpha = 1;
          drawBitmap(bitmaps.get(bracket.rightIdx), w, h, rect);
        } else {
          ctx.globalAlpha = 1;
          drawBitmap(bitmaps.get(bracket.leftIdx), w, h, rect);
        }
        if (blendStep > 0 && blendStep < 32) {
          ctx.globalAlpha = blendStep / 32;
          drawBitmap(bitmaps.get(bracket.rightIdx), w, h, rect);
          ctx.globalAlpha = 1;
        }

        lastDrawnFrameIdx = Math.round(framePos);
        lastRenderKey = key;
        needsDraw = false;
        return;
      }
    }

    const base = exactLower
      ? { idx: lowerIdx, bmp: exactLower }
      : findNearestBitmap(lowerIdx);

    if (!base) return;

    const key = `${base.idx}:single:${w}x${h}`;
    if (!needsDraw && key === lastRenderKey) return;

    if (rect.dy > 0) {
      ctx.fillStyle = BG_COLOR;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.globalAlpha = 1;
    drawBitmap(base.bmp, w, h, rect);

    lastDrawnFrameIdx = base.idx;
    lastRenderKey = key;
    needsDraw = false;
  }

  function updateStages(progress) {
    const pKey = Math.round(progress * 2000);
    if (String(pKey) === lastUiKey) return;
    lastUiKey = String(pKey);

    let leftScrim = 0;
    let rightScrim = 0;
    let regionalScrim = 0;
    let dominantIdx = 0;
    let dominantOpacity = -1;

    stagePanels.forEach((stage, idx) => {
      if (!stage.el) return;
      const rawEnter =
        stage.inStart === stage.inEnd
          ? 1
          : clamp((progress - stage.inStart) / (stage.inEnd - stage.inStart), 0, 1);
      const stageExit =
        stage.outStart === stage.outEnd
          ? 1
          : 1 - smoothstep(stage.outStart, stage.outEnd, progress);
      const stageEnterEased =
        stage.inStart === stage.inEnd ? 1 : smoothstep(stage.inStart, stage.inEnd, progress);
      const stageOpacity = clamp(stageEnterEased * stageExit, 0, 1);
      const panelOpacity = stage.hasBackdrop
        ? stageOpacity
        : (rawEnter > 0 ? stageExit : 0);

      const panelRounded = Math.round(panelOpacity * 1000) / 1000;
      if (stage.lastPanelOp !== panelRounded) {
        stage.lastPanelOp = panelRounded;
        stage.el.style.opacity = panelRounded.toFixed(3);
      }

      const isAnimating = panelRounded > 0.001 && panelRounded < 0.999;
      if (stage.lastAnimating !== isAnimating) {
        stage.lastAnimating = isAnimating;
        stage.el.classList.toggle('is-animating', isAnimating);
      }

      // Skip hidden stagger items once they are already settled at opacity 0
      const shouldUpdateItems = panelRounded > 0.001 || stage.itemsVisible !== false;
      if (shouldUpdateItems) {
        stage.itemsVisible = panelRounded > 0.001;
        const count = stage.items.length;
        const staggerSpread = 0.44;
        const itemSpan = 0.56;
        stage.items.forEach((item, itemIdx) => {
          const startT = count > 1 ? (itemIdx / (count - 1)) * staggerSpread : 0;
          const itemEnter =
            stage.inStart === stage.inEnd
              ? 1
              : smoothstep(startT, startT + itemSpan, rawEnter);
          const shiftY = (1 - itemEnter) * 18 - (1 - stageExit) * 14;
          const opVal = Math.round(itemEnter * 1000) / 1000;
          const yVal = Math.round(shiftY * 10) / 10;

          if (item._lastOp !== opVal) {
            item._lastOp = opVal;
            item.style.opacity = opVal.toFixed(3);
          }
          if (item._lastY !== yVal) {
            item._lastY = yVal;
            item.style.setProperty('--scroll-y', `${yVal.toFixed(1)}px`);
          }
        });
      }

      if (stage.scrim === 'left') {
        leftScrim = Math.max(leftScrim, stageOpacity);
      } else if (stage.scrim === 'right') {
        rightScrim = Math.max(rightScrim, stageOpacity);
      } else if (stage.scrim === 'regional') {
        regionalScrim = Math.max(regionalScrim, stageOpacity);
      }

      if (stageOpacity > dominantOpacity) {
        dominantOpacity = stageOpacity;
        dominantIdx = idx;
      }
    });

    stagePanels.forEach((stage, idx) => {
      if (!stage.el) return;
      const interactive = idx === dominantIdx && dominantOpacity >= 0.35;
      if (stage.lastInteractive !== interactive) {
        stage.lastInteractive = interactive;
        stage.el.classList.toggle('is-interactive', interactive);
        stage.el.setAttribute('aria-hidden', String(!interactive));
      }
    });

    const leftVal = Math.round(leftScrim * 1000) / 1000;
    if (scrimLeft && lastScrimLeft !== leftVal) {
      lastScrimLeft = leftVal;
      scrimLeft.style.opacity = leftVal.toFixed(3);
    }
    const rightVal = Math.round(rightScrim * 1000) / 1000;
    if (scrimRight && lastScrimRight !== rightVal) {
      lastScrimRight = rightVal;
      scrimRight.style.opacity = rightVal.toFixed(3);
    }
    const regVal = Math.round(regionalScrim * 1000) / 1000;
    if (scrimRegional && lastScrimRegional !== regVal) {
      lastScrimRegional = regVal;
      scrimRegional.style.opacity = regVal.toFixed(3);
    }

    const railPct = Math.round(progress * 1000) / 10;
    if (railFill && lastRailPct !== railPct) {
      lastRailPct = railPct;
      railFill.style.height = `${railPct.toFixed(1)}%`;
    }

    if (lastDominantIdx !== dominantIdx) {
      lastDominantIdx = dominantIdx;
      railDots.forEach((dot, idx) => {
        dot.classList.toggle('is-active', idx === dominantIdx);
      });
      navStageLinks.forEach((link) => {
        const stageIdx = Number(link.getAttribute('data-nav-stage'));
        link.classList.toggle('is-active', stageIdx === dominantIdx);
      });
    }
  }

  function tick(timestamp) {
    rafId = null;

    if (!lastTimestamp) lastTimestamp = timestamp;
    const dt = Math.min((timestamp - lastTimestamp) / 1000, 0.05);
    lastTimestamp = timestamp;

    const diff = targetProgress - currentProgress;
    if (Math.abs(diff) <= SNAP_EPSILON) {
      currentProgress = targetProgress;
    } else {
      const factor = 1 - Math.exp(-SMOOTHING_LAMBDA * dt);
      currentProgress += diff * factor;
    }

    renderFrame(currentProgress);
    updateStages(currentProgress);

    if (currentProgress !== targetProgress) {
      scheduleTick();
    } else {
      lastTimestamp = 0;
    }
  }

  function scheduleTick() {
    if (rafId === null) {
      rafId = requestAnimationFrame(tick);
    }
  }

  function onScroll() {
    if (siteHeader) {
      const isScrolled = (window.scrollY || window.pageYOffset || 0) > 12;
      if (isScrolled !== lastIsScrolled) {
        lastIsScrolled = isScrolled;
        siteHeader.classList.toggle('is-scrolled', isScrolled);
      }
    }
  }

  function resizeCanvas() {
    const rect = stageContainer.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width));
    const cssH = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR);

    const pixelW = Math.round(cssW * dpr);
    const pixelH = Math.round(cssH * dpr);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
      cachedDrawRect = getDrawRect(pixelW, pixelH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (!lastRenderKey) {
        ctx.fillStyle = BG_COLOR;
        ctx.fillRect(0, 0, pixelW, pixelH);
      }
    }

    needsDraw = true;
    scheduleTick();
  }

  function initUI() {
    const dropdown = document.getElementById('services-dropdown');
    const dropdownTrigger = dropdown?.querySelector('.nav-dropdown__trigger');
    const dropdownMenu = document.getElementById('services-menu');

    const closeDropdown = () => {
      if (!dropdown || !dropdownTrigger || !dropdownMenu) return;
      dropdown.classList.remove('is-open');
      dropdownTrigger.setAttribute('aria-expanded', 'false');
      dropdownMenu.hidden = true;
    };

    if (dropdown && dropdownTrigger && dropdownMenu) {
      dropdownTrigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = dropdown.classList.contains('is-open');
        if (isOpen) {
          closeDropdown();
        } else {
          dropdown.classList.add('is-open');
          dropdownTrigger.setAttribute('aria-expanded', 'true');
          dropdownMenu.hidden = false;
        }
      });

      document.addEventListener('click', (e) => {
        if (!dropdown.contains(e.target)) {
          closeDropdown();
        }
      });
    }

    const mobileToggle = document.getElementById('mobile-menu-toggle');
    const mobileDrawer = document.getElementById('mobile-drawer');

    if (mobileToggle && mobileDrawer) {
      mobileToggle.addEventListener('click', () => {
        const nextOpen = mobileDrawer.hidden;
        mobileDrawer.hidden = !nextOpen;
        mobileToggle.setAttribute('aria-expanded', String(nextOpen));
      });
    }

    const regionSelect = document.getElementById('modal-region-select');

    // Unified scroll-to-stage navigation (closes regional portal if open)
    document.querySelectorAll('[data-scroll-target]').forEach((el) => {
      el.addEventListener('click', () => {
        const target = parseFloat(el.getAttribute('data-scroll-target'));
        const region = el.getAttribute('data-region');
        if (region && regionSelect) {
          regionSelect.value = region;
        }
        closeDropdown();
        if (mobileDrawer && mobileToggle) {
          mobileDrawer.hidden = true;
          mobileToggle.setAttribute('aria-expanded', 'false');
        }
        if (region && typeof activeRegionalName === 'string') {
          const matchingCard = document.querySelector(`.regional-card[data-region="${CSS.escape(region)}"]`);
          if (matchingCard && Math.abs(currentProgress - 0.67) < 0.14) {
            openRegionalPortal(matchingCard, region);
            return;
          }
        }
        if (activeRegionalPortal) {
          closeRegionalPortal(true);
        }
        if (!Number.isNaN(target)) {
          scrollToProgress(target);
        }
      });
    });

    // Stage 02: Role selection cards
    const roleSolutions = {
      lender: {
        kicker: 'LENDER SOLUTIONS',
        summary:
          'USPAP-compliant residential, commercial, and bridge-lending appraisals across New York with automated review workflows and predictable turnaround.',
      },
      broker: {
        kicker: 'BROKER ADVISORY',
        summary:
          'Pre-listing pricing opinions, development feasibility studies, and hyper-local New York comparable analysis to accelerate client transactions.',
      },
      appraiser: {
        kicker: 'APPRAISER NETWORK',
        summary:
          'Join ROSU’s vetted New York appraisal panel with streamlined engagement scheduling, standardized data tools, and dedicated quality support.',
      },
      homeowner: {
        kicker: 'PRIVATE HOMEOWNER',
        summary:
          'Independent valuations for Manhattan, Brooklyn, and tri-state co-ops, condos, townhouses, estate planning, and property tax challenges.',
      },
      other: {
        kicker: 'INSTITUTIONAL & LEGAL',
        summary:
          'Custom valuation programs for attorneys, family offices, municipalities, and portfolio managers requiring defensible New York reporting.',
      },
    };

    const roleCards = document.querySelectorAll('.role-card');
    const solutionResult = document.getElementById('solution-result');
    const solutionKicker = document.getElementById('solution-kicker');
    const solutionSummary = document.getElementById('solution-summary');

    roleCards.forEach((card) => {
      card.addEventListener('click', () => {
        const role = card.getAttribute('data-role');
        const detail = roleSolutions[role];
        if (!detail || !solutionResult || !solutionKicker || !solutionSummary) return;

        roleCards.forEach((btn) => {
          const active = btn === card;
          btn.classList.toggle('is-selected', active);
          btn.setAttribute('aria-pressed', String(active));
        });

        solutionKicker.textContent = detail.kicker;
        solutionSummary.textContent = detail.summary;
        solutionResult.hidden = false;
      });
    });

    // 4-Phase Interactive 3D Regional Card-to-Environment Transitions & 70/30 Destination Layout
    const REGION_ORDER = [
      'Hudson Valley',
      'Central New York',
      'New York High Rises',
      'Brooklyn & Outer Boroughs',
    ];

    const REGIONS_DATA = {
      'Hudson Valley': {
        image: 'assets/region-hudson-valley.jpg',
        imgPos: 'center 40%',
        heroImgPos: '66% 42%',
        sideImgPos: 'right 42%',
        cardDesc: 'Historic estates, residential communities and mixed-use properties.',
        heroDesc:
          'Property valuation expertise for historic estates, residential communities and mixed-use properties across the Hudson Valley.',
        sequence: null,
        cameraMotion: {
          startScale: 1.03,
          endScale: 1.13,
          startX: 0.04,
          endX: 0.08,
          startY: 0.008,
          endY: -0.012,
        },
        mapZone: 'M78 36L88 38L84 52L87 63L77 62L75 48Z',
        mapLine: { x1: 81, y1: 51, x2: 114, y2: 51 },
        mapDot: { cx: 81, cy: 51 },
        mapLabel: 'HUDSON VALLEY',
        kpis: [
          ['$1.2B+', 'Valuations Completed'],
          ['25+', 'Hudson Valley Counties'],
          ['98%', 'Client Satisfaction'],
        ],
        tabs: {
          overview: {
            heading: 'The Hudson Valley Market',
            copy: 'A diverse and historically significant region with a unique mix of residential, commercial and investment properties.',
          },
          propertyTypes: {
            heading: 'Estates, Acreage & Mixed-Use',
            copy: 'Tailored appraisals covering riverfront historic estates, boutique hospitality assets, residential subdivisions and agricultural land.',
          },
          insights: {
            heading: 'Regional Liquidity & Demand',
            copy: 'Sustained buyer demand across Dutchess, Westchester, Columbia and Ulster corridors continues supporting prime estate values.',
          },
          valuations: {
            heading: 'Representative Engagements',
            copy: 'Recent assignments include riverfront historic manors, multifamily communities in Beacon and institutional mixed-use campuses.',
          },
        },
      },
      'New York High Rises': {
        image: 'assets/region-ny-highrises.jpg',
        imgPos: 'center 26%',
        heroImgPos: '62% 34%',
        sideImgPos: '72% 32%',
        cardDesc: 'Office, residential and mixed-use towers across Manhattan.',
        heroDesc:
          'Institutional valuation precision for Manhattan office towers, luxury condominiums and vertical mixed-use assets across the skyline.',
        sequence: {
          prefix: 'frames_seq7/optimized/frame-',
          pad: 3,
          ext: 'webp',
          start: 115,
          end: 238,
          cropY: 10,
        },
        cameraMotion: null,
        mapZone: 'M77 60L84 61L83 68L76 67Z',
        mapLine: { x1: 80, y1: 64, x2: 114, y2: 64 },
        mapDot: { cx: 80, cy: 64 },
        mapLabel: 'MANHATTAN HIGH RISES',
        kpis: [
          ['$4.8B+', 'Tower Assets Valued'],
          ['180+', 'Manhattan Submarkets'],
          ['99%', 'Lender Acceptance'],
        ],
        tabs: {
          overview: {
            heading: 'The Manhattan High-Rise Market',
            copy: 'Complex vertical valuations anchored by Class-A commercial leasing dynamics, trophy residential sales and air-rights analysis.',
          },
          propertyTypes: {
            heading: 'Commercial & Luxury Towers',
            copy: 'USPAP-compliant valuations for Midtown and Downtown office towers, supertall condominiums, branded residences and retail podiums.',
          },
          insights: {
            heading: 'Trophy Tower Bifurcation',
            copy: 'Amenity-rich Grade-A buildings and prime residential towers continue outperforming older non-repositioned Manhattan stock.',
          },
          valuations: {
            heading: 'Representative Engagements',
            copy: 'Recent tower valuations span Hudson Yards commercial floors, Tribeca mixed-use developments and Lower Manhattan waterfront assets.',
          },
        },
      },
      'Central New York': {
        image: 'assets/region-central-ny.jpg',
        imgPos: 'center 40%',
        heroImgPos: '66% 38%',
        sideImgPos: 'right 38%',
        cardDesc: 'Commercial, institutional and regional assets across the state.',
        heroDesc:
          'Comprehensive appraisal services for neoclassical institutional properties, civic corridors and commercial portfolios across Central New York.',
        sequence: null,
        cameraMotion: {
          startScale: 1.03,
          endScale: 1.12,
          startX: 0.03,
          endX: 0.07,
          startY: 0.008,
          endY: -0.01,
        },
        mapZone: 'M42 33L65 25L73 42L68 58L44 58L38 45Z',
        mapLine: { x1: 56, y1: 42, x2: 114, y2: 42 },
        mapDot: { cx: 56, cy: 42 },
        mapLabel: 'CENTRAL NEW YORK',
        kpis: [
          ['$940M+', 'Regional Valuations'],
          ['16', 'Statewide Corridors'],
          ['98%', 'On-Time Delivery'],
        ],
        tabs: {
          overview: {
            heading: 'The Central New York Market',
            copy: 'Stable institutional, civic, industrial and commercial fundamentals anchored by regional universities, healthcare and logistics.',
          },
          propertyTypes: {
            heading: 'Institutional & Civic Assets',
            copy: 'Specialized appraisal methodologies for government facilities, medical campuses, industrial parks and downtown commercial blocks.',
          },
          insights: {
            heading: 'Infrastructure Growth Corridors',
            copy: 'Semiconductor, manufacturing and university expansion investments are driving steady commercial absorption across the region.',
          },
          valuations: {
            heading: 'Representative Engagements',
            copy: 'Recent engagements include municipal headquarters, multi-building healthcare campuses and regional distribution portfolios.',
          },
        },
      },
      'Brooklyn & Outer Boroughs': {
        image: 'assets/region-brooklyn.jpg',
        imgPos: 'center 40%',
        heroImgPos: '60% 45%',
        sideImgPos: '64% 46%',
        cardDesc: "Commercial, residential and development properties across NYC's boroughs.",
        heroDesc:
          'Neighborhood-level valuation depth across Brooklyn brownstones, waterfront developments, Brooklyn Bridge corridors and outer-borough portfolios.',
        sequence: {
          prefix: 'frames_seq2/optimized/frame-',
          pad: 3,
          ext: 'webp',
          start: 105,
          end: 238,
          cropY: 10,
        },
        cameraMotion: null,
        mapZone: 'M82 62L99 63L96 72L79 70Z',
        mapLine: { x1: 88, y1: 67, x2: 114, y2: 67 },
        mapDot: { cx: 88, cy: 67 },
        mapLabel: 'BROOKLYN & BOROUGHS',
        kpis: [
          ['$2.6B+', 'Borough Assets Valued'],
          ['42+', 'Neighborhood Submarkets'],
          ['98%', 'Client Satisfaction'],
        ],
        tabs: {
          overview: {
            heading: 'The Brooklyn & Outer Borough Market',
            copy: 'High-velocity residential townhouse, multifamily, waterfront development and neighborhood retail valuation expertise.',
          },
          propertyTypes: {
            heading: 'Brownstones, Multifamily & Sites',
            copy: 'Detailed appraisals for historic brownstones, rent-stabilized multifamily buildings, industrial conversions and waterfront development sites.',
          },
          insights: {
            heading: 'Waterfront & Transit Corridors',
            copy: 'DUMBO, Brooklyn Heights, Williamsburg and Long Island City continue demonstrating strong residential and mixed-use resilience.',
          },
          valuations: {
            heading: 'Representative Engagements',
            copy: 'Recent engagements cover historic Brooklyn Heights townhouses, East River mixed-use sites and Queens multifamily portfolios.',
          },
        },
      },
    };

    const stageRegional = document.getElementById('stage-regional');
    const regionPortal = document.getElementById('region-portal');
    const portalBackdrop = document.getElementById('portal-backdrop');
    const portalCard = document.getElementById('portal-card');
    const portalImage = document.getElementById('portal-image');
    const portalCanvas = document.getElementById('portal-canvas');
    const portalCtx = portalCanvas ? portalCanvas.getContext('2d', { alpha: false }) : null;
    const portalScrim = document.getElementById('portal-scrim');
    const portalFooter = document.getElementById('portal-card-footer');
    const portalCardTitle = document.getElementById('portal-card-title');
    const portalCardDesc = document.getElementById('portal-card-desc');

    const regionDetail = document.getElementById('region-detail');
    const regionDetailContent = document.getElementById('region-detail-content');
    const regionHeroImg = document.getElementById('region-hero-img');
    const regionHeroCanvas = document.getElementById('region-hero-canvas');
    const regionHeroCtx = regionHeroCanvas ? regionHeroCanvas.getContext('2d', { alpha: false }) : null;
    const regionSideList = document.getElementById('region-side-list');
    const regionBackBtn = document.getElementById('region-back-btn');
    const regionDetailTitle = document.getElementById('region-detail-title');
    const regionDetailDesc = document.getElementById('region-detail-desc');
    const regionRequestBtn = document.getElementById('region-request-btn');
    const regionExploreBtn = document.getElementById('region-explore-btn');
    const regionTabBtns = Array.from(document.querySelectorAll('.region-tab'));
    const regionMarketHeading = document.getElementById('region-market-heading');
    const regionMarketCopy = document.getElementById('region-market-copy');
    const regionKpis = [
      [document.getElementById('region-kpi-1-val'), document.getElementById('region-kpi-1-lbl')],
      [document.getElementById('region-kpi-2-val'), document.getElementById('region-kpi-2-lbl')],
      [document.getElementById('region-kpi-3-val'), document.getElementById('region-kpi-3-lbl')],
    ];
    const regionMapZone = document.getElementById('region-map-zone');
    const regionMapLine = document.getElementById('region-map-line');
    const regionMapDot = document.getElementById('region-map-dot');
    const regionMapLabel = document.getElementById('region-map-label');

    // Bounded regional bitmap caches (isolated from main scroll timeline)
    const regionFrameCache = new Map();
    const regionPosterCache = new Map();
    const regionPosterLoading = new Set();

    let activeRegionalPortal = false;
    let activeRegionalName = '';
    let activeSourceCard = null;
    let activePortalRadius = 7;
    let currentPortalT = 0;
    let portalAnimRaf = null;
    let portalSeqRaf = null;
    let portalTransitionToken = 0;
    let cachedCanvasCssW = 0;
    let cachedCanvasCssH = 0;
    let cachedHeroCssW = 0;
    let cachedHeroCssH = 0;

    function easeOutCubic(x) {
      return 1 - Math.pow(1 - clamp(x, 0, 1), 3);
    }

    function easeInOutCubic(x) {
      const t = clamp(x, 0, 1);
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    }

    function getRegionFrameUrl(seq, frameNum) {
      return `${seq.prefix}${String(frameNum).padStart(seq.pad, '0')}.${seq.ext}`;
    }

    function closeBitmapSafe(bmp) {
      if (bmp && typeof bmp.close === 'function') {
        bmp.close();
      }
    }

    function releaseInactiveRegionBitmaps(keepRegionName) {
      for (const [name, store] of regionFrameCache.entries()) {
        if (name === keepRegionName) continue;
        for (const bmp of store.values()) {
          closeBitmapSafe(bmp);
        }
        store.clear();
        regionFrameCache.delete(name);
      }
    }

    function preloadRegionPoster(regionName, data) {
      if (regionPosterCache.has(regionName) || regionPosterLoading.has(regionName)) return;
      regionPosterLoading.add(regionName);

      fetch(data.image, { cache: 'force-cache' })
        .then((res) => (res.ok ? res.blob() : null))
        .then((blob) => {
          if (blob && typeof createImageBitmap === 'function') {
            return createImageBitmap(blob);
          }
          return null;
        })
        .then((bmp) => {
          if (bmp) {
            regionPosterCache.set(regionName, bmp);
            return;
          }
          const img = new Image();
          img.src = data.image;
          img.onload = () => regionPosterCache.set(regionName, img);
        })
        .catch(() => {})
        .finally(() => {
          regionPosterLoading.delete(regionName);
        });
    }

    function preloadRegionAssets(regionName) {
      const data = REGIONS_DATA[regionName];
      if (!data) return;

      preloadRegionPoster(regionName, data);

      const seq = data.sequence;
      if (!seq || regionFrameCache.has(regionName)) return;

      const store = new Map();
      regionFrameCache.set(regionName, store);

      // Load initial frames + frequent anchor keyframes first, then backfill gaps
      const order = [];
      for (let f = seq.start; f <= Math.min(seq.end, seq.start + 18); f++) order.push(f);
      for (let f = seq.start; f <= seq.end; f += 3) {
        if (!order.includes(f)) order.push(f);
      }
      if (!order.includes(seq.end)) order.push(seq.end);
      for (let f = seq.start; f <= seq.end; f++) {
        if (!order.includes(f)) order.push(f);
      }

      let cursor = 0;
      const concurrency = 6;
      const pump = () => {
        if (regionFrameCache.get(regionName) !== store || cursor >= order.length) return;
        const frameNum = order[cursor++];
        const url = getRegionFrameUrl(seq, frameNum);
        fetch(url, { cache: 'force-cache' })
          .then((res) => (res.ok ? res.blob() : null))
          .then((blob) => {
            if (!blob) return null;
            return typeof createImageBitmap === 'function'
              ? createImageBitmap(blob)
              : loadFallbackImage(blob);
          })
          .then((bmp) => {
            if (bmp && regionFrameCache.get(regionName) === store) {
              store.set(frameNum, bmp);
            } else {
              closeBitmapSafe(bmp);
            }
          })
          .catch(() => {})
          .finally(pump);
      };

      for (let i = 0; i < concurrency; i++) pump();
    }

    function syncCanvasElementBounds(canvasEl, ctxEl, cacheW, cacheH) {
      if (!canvasEl || !canvasEl.parentElement) return { pw: 0, ph: 0, cw: 0, ch: 0 };
      let cw = cacheW;
      let ch = cacheH;
      if (cw <= 0 || ch <= 0) {
        const rect = canvasEl.parentElement.getBoundingClientRect();
        cw = Math.max(1, rect.width);
        ch = Math.max(1, rect.height);
      }
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR);
      const pw = Math.max(1, Math.round(cw * dpr));
      const ph = Math.max(1, Math.round(ch * dpr));
      if (canvasEl.width !== pw || canvasEl.height !== ph) {
        canvasEl.width = pw;
        canvasEl.height = ph;
        if (ctxEl) {
          ctxEl.imageSmoothingEnabled = true;
          ctxEl.imageSmoothingQuality = 'high';
        }
      }
      return { pw, ph, cw, ch };
    }

    function syncPortalCanvasBounds() {
      const bounds = syncCanvasElementBounds(portalCanvas, portalCtx, 0, 0);
      cachedCanvasCssW = bounds.cw;
      cachedCanvasCssH = bounds.ch;
      return bounds;
    }

    function syncHeroCanvasBounds() {
      const bounds = syncCanvasElementBounds(regionHeroCanvas, regionHeroCtx, 0, 0);
      cachedHeroCssW = bounds.cw;
      cachedHeroCssH = bounds.ch;
      return bounds;
    }

    function drawRegionSourceFrame(ctxTarget, bmp, pw, ph, cropY, panX, panY, zoom) {
      const sy = cropY > 0 && bmp.height > cropY * 2 ? cropY : 0;
      const sh = cropY > 0 && bmp.height > cropY * 2 ? bmp.height - cropY * 2 : bmp.height;
      const sw = bmp.width;

      const scale = Math.max(pw / sw, ph / sh) * zoom;
      const dw = sw * scale;
      const dh = sh * scale;
      const dx = (pw - dw) * (0.5 + panX);
      const dy = (ph - dh) * (0.5 + panY);
      ctxTarget.drawImage(bmp, 0, sy, sw, sh, dx, dy, dw, dh);
    }

    function paintCanvasSurface(canvasEl, ctxEl, cw, ch, lowerBmp, upperBmp, blend, cropY, panX, panY, zoom) {
      if (!canvasEl || !ctxEl || !lowerBmp) return;
      const bounds = syncCanvasElementBounds(canvasEl, ctxEl, cw, ch);
      if (bounds.pw <= 0 || bounds.ph <= 0) return;

      ctxEl.fillStyle = BG_COLOR;
      ctxEl.fillRect(0, 0, canvasEl.width, canvasEl.height);

      ctxEl.globalAlpha = 1;
      drawRegionSourceFrame(ctxEl, lowerBmp, canvasEl.width, canvasEl.height, cropY, panX, panY, zoom);

      if (upperBmp && upperBmp !== lowerBmp && blend > BLEND_THRESHOLD) {
        ctxEl.globalAlpha = blend;
        drawRegionSourceFrame(ctxEl, upperBmp, canvasEl.width, canvasEl.height, cropY, panX, panY, zoom);
        ctxEl.globalAlpha = 1;
      }
    }

    function findNearestRegionBitmap(store, seq, targetIdx) {
      if (store.has(targetIdx)) return { idx: targetIdx, bmp: store.get(targetIdx) };
      const span = seq.end - seq.start;
      for (let offset = 1; offset <= span; offset++) {
        if (targetIdx - offset >= seq.start && store.has(targetIdx - offset)) {
          return { idx: targetIdx - offset, bmp: store.get(targetIdx - offset) };
        }
        if (targetIdx + offset <= seq.end && store.has(targetIdx + offset)) {
          return { idx: targetIdx + offset, bmp: store.get(targetIdx + offset) };
        }
      }
      return null;
    }

    function startRegionSequencePlayback(regionName, token, targetMode = 'both') {
      const data = REGIONS_DATA[regionName];
      if (!data) return;

      if (targetMode !== 'hero') syncPortalCanvasBounds();
      syncHeroCanvasBounds();

      const startTime = performance.now();
      const duration = 2200;
      let portalShown = false;
      let heroShown = false;

      const revealTargets = () => {
        if (targetMode !== 'hero' && !portalShown && portalCanvas) {
          portalShown = true;
          portalCanvas.style.transition = 'opacity 0.35s ease';
          portalCanvas.style.opacity = '1';
        }
        if (!heroShown && regionHeroCanvas) {
          heroShown = true;
          regionHeroCanvas.style.opacity = '1';
        }
      };

      const step = (now) => {
        if (token !== portalTransitionToken || !activeRegionalPortal) return;
        const t = clamp((now - startTime) / duration, 0, 1);
        const eased = easeOutCubic(t);

        let lower = null;
        let upper = null;
        let blend = 0;
        let cropY = 0;
        let panX = 0;
        let panY = 0;
        let zoom = 1;

        if (data.sequence) {
          const seq = data.sequence;
          const store = regionFrameCache.get(regionName);
          if (store) {
            const framePos = seq.start + (seq.end - seq.start) * eased;
            const lowerIdx = Math.floor(framePos);
            const upperIdx = Math.min(seq.end, lowerIdx + 1);
            blend = framePos - lowerIdx;
            cropY = seq.cropY || 0;

            lower = store.get(lowerIdx) || null;
            upper = store.get(upperIdx) || null;
            if (!lower) {
              const nearest = findNearestRegionBitmap(store, seq, lowerIdx);
              if (nearest) {
                lower = nearest.bmp;
                upper = null;
                blend = 0;
              }
            }
          }
        } else if (data.cameraMotion) {
          const m = data.cameraMotion;
          lower =
            regionPosterCache.get(regionName) ||
            (regionHeroImg && regionHeroImg.complete && regionHeroImg.naturalWidth > 0 ? regionHeroImg : null) ||
            (portalImage.complete && portalImage.naturalWidth > 0 ? portalImage : null);
          zoom = m.startScale + (m.endScale - m.startScale) * eased;
          panX = m.startX + (m.endX - m.startX) * eased;
          panY = m.startY + (m.endY - m.startY) * eased;
        }

        if (lower) {
          if (targetMode !== 'hero') {
            paintCanvasSurface(portalCanvas, portalCtx, cachedCanvasCssW, cachedCanvasCssH, lower, upper, blend, cropY, panX, panY, zoom);
          }
          paintCanvasSurface(regionHeroCanvas, regionHeroCtx, cachedHeroCssW, cachedHeroCssH, lower, upper, blend, cropY, panX, panY, zoom);
          revealTargets();
        }

        if (t < 1) {
          portalSeqRaf = requestAnimationFrame(step);
        }
      };

      portalSeqRaf = requestAnimationFrame(step);
    }

    function renderSideRegionCards(activeName) {
      if (!regionSideList) return;
      const others = REGION_ORDER.filter((name) => name !== activeName);
      regionSideList.innerHTML = '';

      others.forEach((name) => {
        const info = REGIONS_DATA[name];
        if (!info) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'region-side-card';
        btn.setAttribute('data-region-switch', name);

        const media = document.createElement('span');
        media.className = 'region-side-card__media';
        media.setAttribute('aria-hidden', 'true');

        const img = document.createElement('img');
        img.className = 'region-side-card__img';
        img.src = info.image;
        img.alt = '';
        img.style.objectPosition = info.sideImgPos || info.imgPos;

        const scrim = document.createElement('span');
        scrim.className = 'region-side-card__scrim';

        media.appendChild(img);
        media.appendChild(scrim);

        const content = document.createElement('span');
        content.className = 'region-side-card__content';

        const back = document.createElement('span');
        back.className = 'region-side-card__back';
        back.innerHTML =
          '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13 8H3M3 8L7 4M3 8L7 12" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg><span>ALL REGIONS</span>';

        const eyebrow = document.createElement('span');
        eyebrow.className = 'region-side-card__eyebrow';
        eyebrow.textContent = 'NEW YORK REGION';

        const title = document.createElement('span');
        title.className = 'region-side-card__title';
        title.textContent = name;

        content.appendChild(back);
        content.appendChild(eyebrow);
        content.appendChild(title);

        btn.appendChild(media);
        btn.appendChild(content);

        btn.addEventListener('mouseenter', () => preloadRegionAssets(name), { passive: true });
        btn.addEventListener('focus', () => preloadRegionAssets(name), { passive: true });
        btn.addEventListener('click', () => switchRegionInDetail(name));

        regionSideList.appendChild(btn);
      });
    }

    function populateRegionDetail(regionName) {
      const data = REGIONS_DATA[regionName];
      if (!data) return;

      if (regionHeroImg) {
        regionHeroImg.src = data.image;
        regionHeroImg.style.objectPosition = data.heroImgPos || data.imgPos;
      }
      if (regionDetailTitle) regionDetailTitle.textContent = regionName;
      if (regionDetailDesc) regionDetailDesc.textContent = data.heroDesc;
      if (regionMapZone && data.mapZone) {
        regionMapZone.setAttribute('d', data.mapZone);
      }
      if (regionMapLine && data.mapLine) {
        regionMapLine.setAttribute('x1', String(data.mapLine.x1));
        regionMapLine.setAttribute('y1', String(data.mapLine.y1));
        regionMapLine.setAttribute('x2', String(data.mapLine.x2));
        regionMapLine.setAttribute('y2', String(data.mapLine.y2));
      }
      if (regionMapDot) {
        regionMapDot.setAttribute('cx', String(data.mapDot.cx));
        regionMapDot.setAttribute('cy', String(data.mapDot.cy));
      }
      if (regionMapLabel) regionMapLabel.textContent = data.mapLabel;

      regionKpis.forEach(([valEl, lblEl], i) => {
        const pair = data.kpis[i];
        if (valEl && lblEl && pair) {
          valEl.textContent = pair[0];
          lblEl.textContent = pair[1];
        }
      });

      const setTab = (tabKey) => {
        const info = data.tabs[tabKey] || data.tabs.overview;
        if (regionMarketHeading) regionMarketHeading.textContent = info.heading;
        if (regionMarketCopy) regionMarketCopy.textContent = info.copy;
        regionTabBtns.forEach((btn) => {
          const active = btn.getAttribute('data-region-tab') === tabKey;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-selected', String(active));
        });
      };

      setTab('overview');
      regionTabBtns.forEach((btn) => {
        btn.onclick = () => setTab(btn.getAttribute('data-region-tab'));
      });

      renderSideRegionCards(regionName);
    }

    function switchRegionInDetail(nextRegionName) {
      const nextData = REGIONS_DATA[nextRegionName];
      if (!nextData || !activeRegionalPortal || nextRegionName === activeRegionalName) return;

      if (portalSeqRaf) cancelAnimationFrame(portalSeqRaf);
      const token = ++portalTransitionToken;

      const nextCard = document.querySelector(`.regional-card[data-region="${CSS.escape(nextRegionName)}"]`);
      if (activeSourceCard && activeSourceCard !== nextCard) {
        activeSourceCard.classList.remove('is-portal-source');
      }
      if (nextCard) {
        nextCard.classList.add('is-portal-source');
        activeSourceCard = nextCard;
        activePortalRadius = parseFloat(getComputedStyle(nextCard).borderTopLeftRadius) || 7;
      }

      activeRegionalName = nextRegionName;
      if (regionSelect) regionSelect.value = nextRegionName;

      // Sync portal reverse-flight asset cleanly to the newly active region
      portalImage.src = nextData.image;
      const cardImg = nextCard?.querySelector('.regional-card__img');
      portalImage.style.objectPosition = cardImg ? getComputedStyle(cardImg).objectPosition : nextData.imgPos;
      if (portalCardTitle) portalCardTitle.textContent = nextRegionName;
      if (portalCardDesc) portalCardDesc.textContent = nextData.cardDesc;

      releaseInactiveRegionBitmaps(nextRegionName);
      preloadRegionAssets(nextRegionName);

      if (regionHeroCanvas) {
        regionHeroCanvas.style.opacity = '0';
      }
      if (regionDetailContent) {
        regionDetailContent.classList.add('is-switching');
      }

      requestAnimationFrame(() => {
        if (token !== portalTransitionToken) return;
        populateRegionDetail(nextRegionName);
        startRegionSequencePlayback(nextRegionName, token, 'hero');
        setTimeout(() => {
          if (token === portalTransitionToken && regionDetailContent) {
            regionDetailContent.classList.remove('is-switching');
          }
        }, 70);
      });
    }

    function applyPortalGeometry(t, startRect, baseRadius) {
      currentPortalT = t;
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;

      // Phase 1 (0 -> 0.22): Card Lift in 3D perspective
      const pLift = easeOutCubic(clamp(t / 0.22, 0, 1));
      const tiltWave = Math.sin(clamp(t / 0.34, 0, 1) * Math.PI);

      // Phase 2 (0.18 -> 0.62): Smooth expansion toward centered 3D architectural window
      const pCenter = easeInOutCubic(clamp((t - 0.18) / 0.44, 0, 1));
      const midW = Math.min(vw * 0.76, 1080);
      const midH = Math.min(vh * 0.74, 700);
      const midLeft = (vw - midW) * 0.5;
      const midTop = (vh - midH) * 0.5;

      // Phase 3 (0.58 -> 1.0): Full-screen architectural world arrival
      const pFull = easeInOutCubic(clamp((t - 0.58) / 0.42, 0, 1));

      const curLeft =
        (startRect.left + (midLeft - startRect.left) * pCenter) * (1 - pFull);
      const curTop =
        (startRect.top + (midTop - startRect.top) * pCenter) * (1 - pFull);
      const curW =
        startRect.width +
        (midW - startRect.width) * pCenter +
        (vw - midW) * pFull;
      const curH =
        startRect.height +
        (midH - startRect.height) * pCenter +
        (vh - midH) * pFull;

      const midRadius = Math.max(baseRadius, 12);
      const radius = (baseRadius + (midRadius - baseRadius) * pCenter) * (1 - pFull);
      const zLift = pLift * 54 * (1 - pFull);
      const rotX = tiltWave * 3.5;
      const rotY = -tiltWave * 4.5;

      portalCard.style.left = `${curLeft.toFixed(2)}px`;
      portalCard.style.top = `${curTop.toFixed(2)}px`;
      portalCard.style.width = `${curW.toFixed(2)}px`;
      portalCard.style.height = `${curH.toFixed(2)}px`;
      portalCard.style.borderRadius = `${Math.max(0, radius).toFixed(2)}px`;
      portalCard.style.transform = `translate3d(0, 0, ${zLift.toFixed(1)}px) rotateX(${rotX.toFixed(2)}deg) rotateY(${rotY.toFixed(2)}deg)`;
      portalCard.style.boxShadow =
        pFull > 0.96
          ? 'none'
          : `0 ${(18 + pLift * 22).toFixed(0)}px ${(44 + pLift * 36).toFixed(0)}px rgba(18, 18, 17, ${(0.12 + pLift * 0.14).toFixed(3)})`;

      // Keep cached CSS bounds in sync for sequence renderer without extra layout reads
      cachedCanvasCssW = curW;
      cachedCanvasCssH = curH;

      // Collapse footer cleanly during Phase 2 so the image becomes the dominant portal
      const footerVis = 1 - clamp((t - 0.16) / 0.24, 0, 1);
      if (portalFooter) {
        portalFooter.style.opacity = footerVis.toFixed(3);
        portalFooter.style.maxHeight = `${(footerVis * 116).toFixed(1)}px`;
        portalFooter.style.paddingTop = `${(footerVis * 15).toFixed(1)}px`;
        portalFooter.style.paddingBottom = `${(footerVis * 17).toFixed(1)}px`;
        portalFooter.style.borderTopWidth = footerVis > 0.05 ? '1px' : '0px';
      }

      // Subtle camera push into the image during Phase 3
      const imgScale = 1 + pFull * 0.05;
      const imgShiftX = pFull * 3.5;
      portalImage.style.transform = `translate3d(${imgShiftX.toFixed(2)}%, 0, 0) scale(${imgScale.toFixed(4)})`;

      if (portalBackdrop) {
        portalBackdrop.style.opacity = clamp(t / 0.45, 0, 1).toFixed(3);
      }
      if (portalScrim) {
        portalScrim.style.opacity = pFull.toFixed(3);
      }
    }

    function openRegionalPortal(card, regionName) {
      const data = REGIONS_DATA[regionName];
      if (!data || !regionPortal || !portalCard || !portalImage) return;

      if (portalAnimRaf) cancelAnimationFrame(portalAnimRaf);
      if (portalSeqRaf) cancelAnimationFrame(portalSeqRaf);

      if (activeSourceCard && activeSourceCard !== card) {
        activeSourceCard.classList.remove('is-portal-source');
      }

      const token = ++portalTransitionToken;
      activeRegionalPortal = true;
      activeRegionalName = regionName;
      activeSourceCard = card;

      // Free inactive GPU sequence bitmaps before hydrating selected region
      releaseInactiveRegionBitmaps(regionName);
      preloadRegionAssets(regionName);
      populateRegionDetail(regionName);

      if (regionSelect) regionSelect.value = regionName;

      const cardStyle = getComputedStyle(card);
      const cardImg = card.querySelector('.regional-card__img');
      const imgPos = cardImg ? getComputedStyle(cardImg).objectPosition : data.imgPos;
      activePortalRadius = parseFloat(cardStyle.borderTopLeftRadius) || 7;

      const startRect = card.getBoundingClientRect();
      portalImage.src = data.image;
      portalImage.style.objectPosition = imgPos;
      portalImage.style.transform = 'translate3d(0, 0, 0) scale(1)';
      if (portalCanvas) {
        portalCanvas.style.transition = 'none';
        portalCanvas.style.opacity = '0';
      }
      if (regionHeroCanvas) {
        regionHeroCanvas.style.opacity = '0';
      }
      if (portalCardTitle) portalCardTitle.textContent = regionName;
      if (portalCardDesc) portalCardDesc.textContent = data.cardDesc;

      if (regionDetail) regionDetail.classList.remove('is-visible');
      document.body.classList.remove('is-region-detail-open');
      regionPortal.hidden = false;
      regionPortal.classList.add('is-open');
      regionPortal.setAttribute('aria-hidden', 'false');

      document.documentElement.style.overflow = 'hidden';
      card.classList.add('is-portal-source');
      if (stageRegional) stageRegional.classList.add('is-receded');

      applyPortalGeometry(0, startRect, activePortalRadius);

      const duration = 1280;
      const startTime = performance.now();
      let sequenceStarted = false;

      const step = (now) => {
        if (token !== portalTransitionToken) return;
        const t = clamp((now - startTime) / duration, 0, 1);
        applyPortalGeometry(t, startRect, activePortalRadius);

        // Begin advancing regional architectural canvas once entering Phase 3
        if (t >= 0.56 && !sequenceStarted) {
          sequenceStarted = true;
          startRegionSequencePlayback(regionName, token, 'both');
        }

        if (t < 1) {
          portalAnimRaf = requestAnimationFrame(step);
        } else if (regionDetail) {
          document.body.classList.add('is-region-detail-open');
          regionDetail.classList.add('is-visible');
          syncHeroCanvasBounds();
        }
      };

      portalAnimRaf = requestAnimationFrame(step);
    }

    function closeRegionalPortal(instant) {
      if (!activeRegionalPortal || !regionPortal || !portalCard) return;

      if (portalAnimRaf) cancelAnimationFrame(portalAnimRaf);
      if (portalSeqRaf) cancelAnimationFrame(portalSeqRaf);

      const token = ++portalTransitionToken;
      const targetCard = activeSourceCard;
      const startT = clamp(currentPortalT || 1, 0, 1);

      document.body.classList.remove('is-region-detail-open');
      if (regionDetail) regionDetail.classList.remove('is-visible');

      const finishClose = () => {
        activeRegionalPortal = false;
        activeRegionalName = '';
        currentPortalT = 0;
        regionPortal.classList.remove('is-open');
        regionPortal.hidden = true;
        regionPortal.setAttribute('aria-hidden', 'true');
        if (portalCanvas) {
          portalCanvas.style.transition = 'none';
          portalCanvas.style.opacity = '0';
        }
        if (regionHeroCanvas) {
          regionHeroCanvas.style.opacity = '0';
        }
        portalCard.style.cssText = '';
        if (portalFooter) portalFooter.style.cssText = '';
        if (portalImage) portalImage.style.transform = '';
        if (portalBackdrop) portalBackdrop.style.opacity = '0';
        if (portalScrim) portalScrim.style.opacity = '0';
        if (stageRegional) stageRegional.classList.remove('is-receded');
        if (targetCard) targetCard.classList.remove('is-portal-source');
        activeSourceCard = null;
        document.documentElement.style.overflow = '';
        if (instant) {
          releaseInactiveRegionBitmaps('');
        }
      };

      if (instant || !targetCard || startT <= 0.02) {
        finishClose();
        return;
      }

      if (portalCanvas) {
        portalCanvas.style.transition = 'opacity 0.28s ease';
        portalCanvas.style.opacity = '0';
      }

      const endRect = targetCard.getBoundingClientRect();
      const baseRadius = parseFloat(getComputedStyle(targetCard).borderTopLeftRadius) || activePortalRadius;
      const duration = Math.max(260, Math.round(860 * startT));
      const delay = startT > 0.7 ? 140 : 0;
      const startTime = performance.now() + delay;

      const step = (now) => {
        if (token !== portalTransitionToken) return;
        if (now < startTime) {
          portalAnimRaf = requestAnimationFrame(step);
          return;
        }
        const elapsed = (now - startTime) / duration;
        const t = clamp(startT * (1 - elapsed), 0, 1);
        applyPortalGeometry(t, endRect, baseRadius);

        if (t > 0) {
          portalAnimRaf = requestAnimationFrame(step);
        } else {
          finishClose();
        }
      };

      portalAnimRaf = requestAnimationFrame(step);
    }

    // Re-sync fullscreen canvas & hero geometry on viewport resize while open
    window.addEventListener(
      'resize',
      () => {
        if (!activeRegionalPortal || !activeSourceCard || currentPortalT < 0.99) return;
        applyPortalGeometry(1, activeSourceCard.getBoundingClientRect(), activePortalRadius);
        syncPortalCanvasBounds();
        syncHeroCanvasBounds();
        const data = REGIONS_DATA[activeRegionalName];
        if (!data) return;
        if (data.sequence) {
          const store = regionFrameCache.get(activeRegionalName);
          const bmp = store?.get(data.sequence.end);
          if (bmp) {
            paintCanvasSurface(regionHeroCanvas, regionHeroCtx, cachedHeroCssW, cachedHeroCssH, bmp, null, 0, data.sequence.cropY || 0, 0, 0, 1);
          }
        } else if (data.cameraMotion) {
          const bmp = regionPosterCache.get(activeRegionalName) || (regionHeroImg?.complete ? regionHeroImg : null);
          if (bmp) {
            const m = data.cameraMotion;
            paintCanvasSurface(regionHeroCanvas, regionHeroCtx, cachedHeroCssW, cachedHeroCssH, bmp, null, 0, 0, m.endX, m.endY, m.endScale);
          }
        }
      },
      { passive: true }
    );

    // Connect all four regional cards + preload on hover/focus
    document.querySelectorAll('.regional-card').forEach((card) => {
      const region = card.getAttribute('data-region');
      if (!region) return;

      card.addEventListener('mouseenter', () => preloadRegionAssets(region), { passive: true });
      card.addEventListener('focus', () => preloadRegionAssets(region), { passive: true });

      const trigger = () => openRegionalPortal(card, region);
      card.addEventListener('click', trigger);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          trigger();
        }
      });
    });

    if (regionBackBtn) {
      regionBackBtn.addEventListener('click', () => closeRegionalPortal(false));
    }

    if (regionRequestBtn) {
      regionRequestBtn.addEventListener('click', () => {
        if (activeRegionalName && regionSelect) {
          regionSelect.value = activeRegionalName;
        }
        openModal('contact-modal');
      });
    }

    if (regionExploreBtn) {
      regionExploreBtn.addEventListener('click', () => {
        const propTab = document.querySelector('.region-tab[data-region-tab="propertyTypes"]');
        if (propTab) propTab.click();
      });
    }

    // Stage 03: Capability cards
    document.querySelectorAll('.capability-card').forEach((card) => {
      const trigger = () => openModal('story-modal');
      card.addEventListener('click', trigger);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          trigger();
        }
      });
    });

    function openModal(id) {
      const modal = document.getElementById(id);
      if (!modal) return;
      closeAllModals();
      modal.hidden = false;
      if (mobileDrawer && mobileToggle) {
        mobileDrawer.hidden = true;
        mobileToggle.setAttribute('aria-expanded', 'false');
      }
      const focusable = modal.querySelector('input, button, select, textarea');
      if (focusable) focusable.focus();
    }

    function closeAllModals() {
      document.querySelectorAll('.modal-backdrop').forEach((modal) => {
        modal.hidden = true;
      });
    }

    document.querySelectorAll('[data-modal-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-modal-open');
        if (id) openModal(id);
      });
    });

    document.querySelectorAll('[data-modal-close]').forEach((btn) => {
      btn.addEventListener('click', closeAllModals);
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeAllModals();
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeDropdown();
        const anyModalOpen = Array.from(document.querySelectorAll('.modal-backdrop')).some((m) => !m.hidden);
        if (anyModalOpen) {
          closeAllModals();
        } else if (activeRegionalPortal) {
          closeRegionalPortal(false);
        }
      }
    });

    const contactForm = document.getElementById('contact-form');
    const contactStatus = document.getElementById('contact-status');
    if (contactForm && contactStatus) {
      contactForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const region = regionSelect ? regionSelect.value : 'New York';
        contactStatus.textContent = `Thank you. Your ${region} valuation inquiry has been logged for our New York desk.`;
        contactStatus.hidden = false;
        contactForm.reset();
      });
    }

    const portalForm = document.getElementById('portal-form');
    const portalStatus = document.getElementById('portal-status');
    if (portalForm && portalStatus) {
      portalForm.addEventListener('submit', (e) => {
        e.preventDefault();
        portalStatus.textContent = 'Engagement verification link prepared. Check your work inbox to continue.';
        portalStatus.hidden = false;
        portalForm.reset();
      });
    }
  }

  function init() {
    createTimelineTrigger();
    targetProgress = getScrollProgress();
    currentProgress = targetProgress;

    if (siteHeader) {
      lastIsScrolled = (window.scrollY || window.pageYOffset || 0) > 12;
      siteHeader.classList.toggle('is-scrolled', lastIsScrolled);
    }

    resizeCanvas();
    initUI();
    updateStages(currentProgress);

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', resizeCanvas, { passive: true });

    const initialCenter = getActiveCenterIndex();
    fetchFrame(initialCenter).then(() => decodeFrame(initialCenter));
    if (initialCenter !== 0) {
      fetchFrame(0).then(() => decodeFrame(0));
    }
    pumpQueues();
  }

  init();
})();
