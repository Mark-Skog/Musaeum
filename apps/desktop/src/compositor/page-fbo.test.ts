import { describe, expect, it } from 'vitest';

import { Annotator } from './annotator';
import { deriveBackdropColor, deriveFilteredPaperColor } from './color-filter';
import { evaluateProgrammaticCurl } from './curl-math';
import { resolveCurlSheets } from './curl-shader';
import { FramePlanner } from './frame-planner';
import {
  DEFAULT_PAGE_FBO_IDLE_MS,
  MAX_PAGE_FBO_DIMENSION,
  MAX_PAGE_FBO_SLOTS,
  PageFboPool,
  resolvePageFboDimensions,
} from './page-fbo';
import { Reader } from './reader';
import { TileRenderer } from './renderer';
import { TileCache } from './tile-cache';
import { quantizeScale } from './tiles';

interface MockGlAudit {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: OffscreenCanvas;
  readonly createdTextures: { id: number }[];
  readonly deletedTextures: { id: number }[];
  readonly createdFbos: { id: number }[];
  readonly deletedFbos: { id: number }[];
  readonly boundFboHistory: (unknown | null)[];
  readonly viewportHistory: [number, number, number, number][];
  readonly texStorage2DCalls: { levels: number; internalFormat: number; width: number; height: number }[];
  readonly blendEnabled: boolean;
  setPixelColor(rgba: [number, number, number, number]): void;
  liveTextureIds(): number[];
  liveFboIds(): number[];
}

function createAuditedMockGl(options?: {
  maxTextureSize?: number;
  canvasWidth?: number;
  canvasHeight?: number;
}): MockGlAudit {
  const maxTextureSize = options?.maxTextureSize ?? 8192;
  const canvasWidth = options?.canvasWidth ?? 1280;
  const canvasHeight = options?.canvasHeight ?? 800;
  let nextHandle = 1;

  const createdTextures: { id: number }[] = [];
  const deletedTextures: { id: number }[] = [];
  const createdFbos: { id: number }[] = [];
  const deletedFbos: { id: number }[] = [];
  const boundFboHistory: (unknown | null)[] = [];
  const viewportHistory: [number, number, number, number][] = [];
  const texStorage2DCalls: { levels: number; internalFormat: number; width: number; height: number }[] = [];

  let currentViewport: [number, number, number, number] = [0, 0, canvasWidth, canvasHeight];
  let currentBoundFbo: unknown | null = null;
  let pixelRgba: [number, number, number, number] = [255, 255, 255, 255];
  let blendEnabled = false;

  const gl = {
    MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
    MAX_TEXTURE_SIZE: 0x0d33,
    VIEWPORT: 0x0ba2,
    RENDERER: 0x1f01,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MAX_LEVEL: 0x813d,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_NEAREST: 0x2701,
    CLAMP_TO_EDGE: 0x812f,
    UNPACK_ALIGNMENT: 0x0cf5,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLE_STRIP: 0x0005,
    DEPTH_TEST: 0x0b71,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    getParameter: (param: number) => {
      if (param === 0x88ff) return 256;
      if (param === 0x0d33) return maxTextureSize;
      if (param === 0x0ba2) return currentViewport;
      return 'Mock WebGL2 GPU';
    },
    getExtension: (name: string) =>
      name === 'WEBGL_lose_context' ? { loseContext: () => {} } : null,
    createShader: () => ({ kind: 'shader', id: nextHandle++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => ({ kind: 'program', id: nextHandle++ }),
    attachShader: () => {},
    detachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    useProgram: () => {},
    deleteProgram: () => {},
    getUniformLocation: () => ({ kind: 'uniform', id: nextHandle++ }),
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3fv: () => {},
    uniform4f: () => {},
    createTexture: () => {
      const tex = { id: nextHandle++ };
      createdTextures.push(tex);
      return tex;
    },
    activeTexture: () => {},
    bindTexture: () => {},
    texStorage3D: () => {},
    texStorage2D: (_target: number, levels: number, internalFormat: number, width: number, height: number) => {
      texStorage2DCalls.push({ levels, internalFormat, width, height });
    },
    texSubImage3D: () => {},
    texParameteri: () => {},
    generateMipmap: () => {},
    pixelStorei: () => {},
    deleteTexture: (t: { id: number }) => {
      deletedTextures.push(t);
    },
    createBuffer: () => ({ kind: 'buffer', id: nextHandle++ }),
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    deleteBuffer: () => {},
    createVertexArray: () => ({ kind: 'vao', id: nextHandle++ }),
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    deleteVertexArray: () => {},
    createFramebuffer: () => {
      const fbo = { id: nextHandle++ };
      createdFbos.push(fbo);
      return fbo;
    },
    bindFramebuffer: (_target: number, fbo: unknown | null) => {
      currentBoundFbo = fbo;
      boundFboHistory.push(fbo);
    },
    framebufferTexture2D: () => {},
    deleteFramebuffer: (fbo: { id: number }) => {
      deletedFbos.push(fbo);
    },
    drawArraysInstanced: () => {},
    readPixels: (
      _x: number,
      _y: number,
      _w: number,
      _h: number,
      _fmt: number,
      _type: number,
      dst: Uint8Array,
    ) => {
      dst[0] = pixelRgba[0];
      dst[1] = pixelRgba[1];
      dst[2] = pixelRgba[2];
      dst[3] = pixelRgba[3];
    },
    enable: (cap: number) => {
      if (cap === 0x0be2) blendEnabled = true;
    },
    disable: (cap: number) => {
      if (cap === 0x0be2) blendEnabled = false;
    },
    blendFunc: () => {},
    clearColor: () => {},
    clear: () => {},
    viewport: (x: number, y: number, w: number, h: number) => {
      currentViewport = [x, y, w, h];
      viewportHistory.push([x, y, w, h]);
    },
    get currentBoundFbo() {
      return currentBoundFbo;
    },
  } as unknown as WebGL2RenderingContext;

  const canvas = {
    width: canvasWidth,
    height: canvasHeight,
    getContext: () => gl,
    addEventListener: () => {},
  } as unknown as OffscreenCanvas;

  return {
    gl,
    canvas,
    createdTextures,
    deletedTextures,
    createdFbos,
    deletedFbos,
    boundFboHistory,
    viewportHistory,
    texStorage2DCalls,
    get blendEnabled() {
      return blendEnabled;
    },
    setPixelColor(rgba) {
      pixelRgba = rgba;
    },
    liveTextureIds() {
      const dead = new Set(deletedTextures.map((t) => t.id));
      return createdTextures.filter((t) => !dead.has(t.id)).map((t) => t.id);
    },
    liveFboIds() {
      const dead = new Set(deletedFbos.map((f) => f.id));
      return createdFbos.filter((f) => !dead.has(f.id)).map((f) => f.id);
    },
  };
}

describe('PageFboPool & TileRenderer offscreen page composition and zero-leak VRAM lifecycle', () => {
  it('allocates 2 slots (single-page) and 4 slots (double-spread), frees 100% on releaseIdle() and destroy() with 0 WebGL2 leaks', () => {
    const audit = createAuditedMockGl({ maxTextureSize: 8192 });
    const pool = new PageFboPool(audit.gl);

    expect(pool.activeSlotCount).toBe(0);
    expect(pool.allocatedBytes).toBe(0);
    expect(pool.maxTextureDimension).toBe(MAX_PAGE_FBO_DIMENSION);

    // 1. Single-page mode: 2 slots (`curr`, `next`)
    const curr = pool.renderPageToFbo(
      'curr',
      0,
      { x: 100, y: 20, width: 600, height: 800 },
      1.5,
      () => {},
      { nowMs: 1000, mainViewport: [0, 0, 1280, 800] },
    );
    const next = pool.renderPageToFbo(
      'next',
      1,
      { x: 100, y: 20, width: 600, height: 800 },
      1.5,
      () => {},
      { nowMs: 1000, mainViewport: [0, 0, 1280, 800] },
    );

    expect(curr.width).toBe(900);
    expect(curr.height).toBe(1200);
    expect(next.pageIndex).toBe(1);
    expect(pool.activeSlotCount).toBe(2);
    expect(pool.allocatedBytes).toBe(2 * 900 * 1200 * 4);
    // Single mip level (levels === 1), RGBA8
    expect(audit.texStorage2DCalls.every((c) => c.levels === 1)).toBe(true);
    // Restored default framebuffer (null) and main viewport [0, 0, 1280, 800]
    expect(audit.boundFboHistory.at(-1)).toBeNull();
    expect(audit.viewportHistory.at(-1)).toEqual([0, 0, 1280, 800]);

    // Same dimensions on re-render reuse the exact same WebGLTexture without reallocating
    const texturesBeforeReuse = audit.createdTextures.length;
    pool.renderPageToFbo(
      'curr',
      2,
      { x: 100, y: 20, width: 600, height: 800 },
      1.5,
      () => {},
      { nowMs: 1200, mainViewport: [0, 0, 1280, 800] },
    );
    expect(audit.createdTextures.length).toBe(texturesBeforeReuse);

    // Before 2000ms timeout, nothing is released
    expect(pool.releaseIdle(2500, DEFAULT_PAGE_FBO_IDLE_MS)).toBe(0);
    expect(pool.activeSlotCount).toBe(2);

    // After 2000ms idle, both slots are freed -> 0 bytes VRAM, 0 live GPU objects
    expect(pool.releaseIdle(3200, DEFAULT_PAGE_FBO_IDLE_MS)).toBe(2);
    expect(pool.activeSlotCount).toBe(0);
    expect(pool.allocatedBytes).toBe(0);
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);

    // 2. Double-spread mode: 4 slots (`currLeft`, `currRight`, `nextLeft`, `nextRight`)
    for (const [slotId, page] of [
      ['currLeft', 2],
      ['currRight', 3],
      ['nextLeft', 4],
      ['nextRight', 5],
    ] as const) {
      pool.renderPageToFbo(
        slotId,
        page,
        { x: 0, y: 0, width: 500, height: 700 },
        2,
        () => {},
        { nowMs: 5000, mainViewport: [0, 0, 1920, 1080] },
      );
    }
    expect(pool.activeSlotCount).toBe(4);
    expect(audit.liveTextureIds()).toHaveLength(4);
    expect(audit.liveFboIds()).toHaveLength(4);

    // Switching back to single-page `curr` immediately releases partner right-side slots (1 & 3)
    pool.renderPageToFbo(
      'curr',
      6,
      { x: 0, y: 0, width: 500, height: 700 },
      2,
      () => {},
      { nowMs: 5100, mainViewport: [0, 0, 1920, 1080] },
    );
    expect(pool.activeSlotCount).toBe(2);

    // Deterministic destroy deletes 100% of remaining textures and framebuffers
    pool.destroy();
    pool.destroy(); // Idempotent
    expect(pool.activeSlotCount).toBe(0);
    expect(pool.allocatedBytes).toBe(0);
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('clamps 4K/HiDPI FBO dimensions to Math.min(MAX_TEXTURE_SIZE, 4096) preserving aspect ratio and extracts dark paperColor', () => {
    expect(resolvePageFboDimensions({ x: 0, y: 0, width: 2400, height: 3200 }, 2, 4096)).toEqual({
      width: 3072,
      height: 4096,
    });
    expect(resolvePageFboDimensions({ x: 0, y: 0, width: 2400, height: 3200 }, 2, 2048)).toEqual({
      width: 1536,
      height: 2048,
    });

    const audit = createAuditedMockGl({ maxTextureSize: 16384 });
    audit.setPixelColor([20, 22, 26, 255]); // Dark comic/slide page border
    const pool = new PageFboPool(audit.gl);
    const slot = pool.renderPageToFbo(
      'curr',
      0,
      { x: 0, y: 0, width: 3000, height: 3000 },
      2,
      () => {},
      { nowMs: 100 },
    );
    expect(slot.width).toBe(4096);
    expect(slot.height).toBe(4096);
    expect(slot.paperColor[0]).toBeCloseTo(20 / 255, 4);
    expect(slot.paperColor[1]).toBeCloseTo(22 / 255, 4);
    expect(slot.paperColor[2]).toBeCloseTo(26 / 255, 4);

    pool.destroy();
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('captures single and double spreads with Annotator marks, skips unchanged frames, re-renders on mid-drag sharp tile arrival, and cleans up via TileRenderer.destroy()', () => {
    const audit = createAuditedMockGl({ canvasWidth: 1400, canvasHeight: 900 });
    const widths = new Float32Array([600, 600, 600, 600, 600, 600]);
    const heights = new Float32Array([800, 800, 800, 800, 800, 800]);
    const reader = new Reader(
      { widths, heights, pageLayout: 'TwoPageRight', direction: 'L2R' },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: false,
        pageTurnStyle: 'curl',
      },
      null,
    );
    reader.resize(1400, 900);
    // Move to spread 1 (pages 1 and 2 facing each other, with spread 2 = pages 3 and 4 next)
    reader.goToPage(1);

    const renderer = new TileRenderer(
      audit.canvas,
      64 * 1024 * 1024,
      () => {},
      () => {},
    );
    const cache = new TileCache(renderer.layers);
    const planner = new FramePlanner(widths, heights, cache);
    const annotator = new Annotator(widths, heights, () => {});

    // Add highlight, underline, and note marks across pages 1 and 2
    annotator.setMarks([
      {
        id: '0192f3a4-5b6c-7d8e-9f01-23456789abc1',
        color: 'yellow',
        kind: 'highlight',
        note: true,
        page: 1,
        quads: [[0.1, 0.2, 0.5, 0.2, 0.5, 0.25, 0.1, 0.25]],
      },
      {
        id: '0192f3a4-5b6c-7d8e-9f01-23456789abc2',
        color: 'blue',
        kind: 'underline',
        note: false,
        page: 2,
        quads: [[0.15, 0.4, 0.7, 0.4, 0.7, 0.44, 0.15, 0.44]],
      },
    ]);

    // Initial capture at start of drag from spread 1 (pages 1,2) -> spread 2 (pages 3,4)
    const firstCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 1, nowMs: 100 },
      1,
      2,
    );
    expect(firstCapture.doubleSpread).toBe(true);
    expect(firstCapture.currLeft?.pageIndex).toBe(1);
    expect(firstCapture.currRight?.pageIndex).toBe(2);
    expect(firstCapture.nextLeft?.pageIndex).toBe(3);
    expect(firstCapture.nextRight?.pageIndex).toBe(4);
    expect(firstCapture.currLeft?.rerendered).toBe(true);
    expect(firstCapture.nextRight?.rerendered).toBe(true);
    expect(renderer.pageFboPool.activeSlotCount).toBe(4);

    // Next drag frame with no new tiles or annotations: 0 re-renders (cache hit)
    const cachedCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 2, nowMs: 116 },
      1,
      2,
    );
    expect(cachedCapture.currLeft?.rerendered).toBe(false);
    expect(cachedCapture.currRight?.rerendered).toBe(false);
    expect(cachedCapture.nextLeft?.rerendered).toBe(false);
    expect(cachedCapture.nextRight?.rerendered).toBe(false);

    // Mid-drag: a higher-resolution tile arrives in TileCache for page 3 (`nextLeft`)!
    const sharpScale = quantizeScale(1.1);
    cache.allocate(3, sharpScale, 0, 0, 3);

    const updatedCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 3, nowMs: 132 },
      1,
      2,
    );
    // Only `nextLeft` (page 3) re-rendered; the other 3 pages stayed cached!
    expect(updatedCapture.nextLeft?.rerendered).toBe(true);
    expect(updatedCapture.currLeft?.rerendered).toBe(false);
    expect(updatedCapture.currRight?.rerendered).toBe(false);
    expect(updatedCapture.nextRight?.rerendered).toBe(false);

    // Exercise full curl shader pass over the 4 spread FBOs + solo cover `[BLANK, 0]` resolution
    const forwardGeom = evaluateProgrammaticCurl(0.5, 0.75, true, 'forward', false);
    const resolvedSpread = resolveCurlSheets(updatedCapture, forwardGeom, 1400, 900);
    expect(resolvedSpread.front?.pageIndex).toBe(2);
    expect(resolvedSpread.back?.pageIndex).toBe(3);
    expect(resolvedSpread.under?.pageIndex).toBe(4);
    expect(resolvedSpread.staticOpposite?.pageIndex).toBe(1);
    renderer.renderCurlFrame(updatedCapture, forwardGeom);

    const coverCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 4, nowMs: 148 },
      0,
      1,
    );
    const resolvedCover = resolveCurlSheets(coverCapture, forwardGeom, 1400, 900);
    expect(resolvedCover.front?.pageIndex).toBe(0);
    expect(resolvedCover.staticOpposite).toBeNull();
    expect(resolvedCover.back?.pageIndex).toBe(1);
    expect(resolvedCover.under?.pageIndex).toBe(2);
    renderer.renderCurlFrame(coverCapture, forwardGeom);

    // Tab suspension / close calls `renderer.destroy()`, deleting tileTexture + frameTexture + curlDummyTexture + all 4 page FBOs
    renderer.destroy();
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('supports up to 6 slots for 2 simultaneous spread leaves, reuses shared pages by pageIndex, restores BLEND after uOverlayOnly, and leaks 0 WebGL2 objects', () => {
    expect(MAX_PAGE_FBO_SLOTS).toBe(6);
    const audit = createAuditedMockGl({ canvasWidth: 1400, canvasHeight: 900 });
    const widths = new Float32Array([600, 600, 600, 600, 600, 600, 600, 600]);
    const heights = new Float32Array([800, 800, 800, 800, 800, 800, 800, 800]);
    const reader = new Reader(
      { widths, heights, pageLayout: 'TwoPageRight', direction: 'L2R' },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: false,
        pageTurnStyle: 'curl',
      },
      null,
    );
    reader.resize(1400, 900);
    reader.goToPage(3); // Spread 2 ([3, 4])

    const renderer = new TileRenderer(
      audit.canvas,
      64 * 1024 * 1024,
      () => {},
      () => {},
    );
    const cache = new TileCache(renderer.layers);
    const planner = new FramePlanner(widths, heights, cache);
    const annotator = new Annotator(widths, heights, () => {});

    // Pass 1 (baseCurl): Spread 2 ([3, 4]) -> Spread 3 ([5, 6]) allocates 4 base slots
    const baseFbos = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 1, nowMs: 500 },
      2,
      3,
      { overlay: false },
    );
    expect(renderer.pageFboPool.activeSlotCount).toBe(4);

    // Pass 2 (overlayCurl): Spread 1 ([1, 2]) -> Spread 2 ([3, 4]) reuses pages 3 & 4 from base
    // slots with rerendered === false and allocates only 2 overlay slots (overlay0, overlay1) -> 6 total!
    const overlayFbos = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 1, nowMs: 500 },
      1,
      2,
      { overlay: true },
    );
    expect(overlayFbos.currLeft?.pageIndex).toBe(1);
    expect(overlayFbos.currRight?.pageIndex).toBe(2);
    expect(overlayFbos.nextLeft?.pageIndex).toBe(3);
    expect(overlayFbos.nextRight?.pageIndex).toBe(4);
    expect(overlayFbos.nextLeft?.rerendered).toBe(false);
    expect(overlayFbos.nextRight?.rerendered).toBe(false);
    expect(overlayFbos.nextLeft?.slot.texture).toBe(baseFbos.currLeft?.slot.texture);
    expect(overlayFbos.nextRight?.slot.texture).toBe(baseFbos.currRight?.slot.texture);
    expect(renderer.pageFboPool.activeSlotCount).toBe(6);

    // Render Pass 1 (uOverlayOnly = 0) + Pass 2 (uOverlayOnly = 1) and verify BLEND is disabled afterwards
    const baseGeom = evaluateProgrammaticCurl(0.22, 0.75, true, 'forward', false);
    const overlayGeom = evaluateProgrammaticCurl(0.74, 0.75, true, 'forward', false);
    renderer.renderCurlFrame(baseFbos, baseGeom, false);
    expect(audit.blendEnabled).toBe(false);
    renderer.renderCurlFrame(overlayFbos, overlayGeom, true);
    expect(audit.blendEnabled).toBe(false);

    // Idle release frees all 6 slots -> 0 bytes VRAM at rest
    expect(renderer.releaseIdlePageFbos(2600, DEFAULT_PAGE_FBO_IDLE_MS)).toBe(6);
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);

    // Re-populate via base -> overlay riffle promotion: Spread 1->2 first, then promote to overlay
    // while Spread 2->3 becomes base with `preservePages: {1, 2, 3, 4}` -> pages 1..4 are 100% reused!
    renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 2, nowMs: 3000 },
      1,
      2,
      { overlay: false },
    );
    const promotedBase = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 3, nowMs: 3016 },
      2,
      3,
      { overlay: false, preservePages: new Set([1, 2, 3, 4]) },
    );
    expect(promotedBase.currLeft?.rerendered).toBe(false);
    expect(promotedBase.currRight?.rerendered).toBe(false);
    expect(promotedBase.nextLeft?.rerendered).toBe(true);
    expect(promotedBase.nextRight?.rerendered).toBe(true);

    const promotedOverlay = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 3, nowMs: 3016 },
      1,
      2,
      { overlay: true },
    );
    expect(promotedOverlay.currLeft?.rerendered).toBe(false);
    expect(promotedOverlay.currRight?.rerendered).toBe(false);
    expect(promotedOverlay.nextLeft?.rerendered).toBe(false);
    expect(promotedOverlay.nextRight?.rerendered).toBe(false);
    expect(renderer.pageFboPool.activeSlotCount).toBe(6);

    renderer.destroy();
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('animates the first curl after the idle timer freed the page buffers from its start, through a late reallocating frame, then frees them again with 0 leaks', () => {
    const audit = createAuditedMockGl({ canvasWidth: 1000, canvasHeight: 800 });
    const widths = new Float32Array(6).fill(600);
    const heights = new Float32Array(6).fill(800);
    const reader = new Reader(
      { widths, heights, pageLayout: null, direction: 'L2R' },
      { devicePixelRatio: 1, comfortableScale: 1.5, prefersReducedMotion: false, pageTurnStyle: 'curl' },
      null,
    );
    reader.resize(1000, 800);
    reader.goToPage(2);
    const renderer = new TileRenderer(audit.canvas, 64 * 1024 * 1024, () => {}, () => {});
    const cache = new TileCache(renderer.layers);
    const planner = new FramePlanner(widths, heights, cache);
    const annotator = new Annotator(widths, heights, () => {});
    let frameNumber = 0;
    let lastPageFboUse = 0;

    /** One compositor frame, as `worker.ts` draws it: advance, capture and draw the leaf, and
     * free the page buffers once nothing moves and they have sat unused for 2 seconds. */
    const frame = (now: number): { moving: boolean; rerendered: boolean } => {
      frameNumber++;
      const moving = reader.advance(now);
      let rerendered = false;
      const curl = reader.activeCurl;
      if (curl !== null) {
        const fbos = renderer.captureSpreadFbos(
          { reader, widths, heights, cache, planner, annotator, frameNumber, nowMs: now },
          curl.fromScreen,
          curl.toScreen,
        );
        rerendered = fbos.curr?.rerendered === true || fbos.next?.rerendered === true;
        renderer.renderCurlFrame(fbos, curl.geometry);
        lastPageFboUse = now;
      }
      if (!moving && renderer.pageFboPool.activeSlotCount > 0) {
        renderer.releaseIdlePageFbos(now);
      }
      return { moving, rerendered };
    };

    let now = 1000;
    frame(now);
    for (const step of [1, -1] as const) {
      const from = reader.currentScreen;
      // The worker keeps drawing for 400 ms after the last motion, then parks; the 2-second idle
      // timer (`DEFAULT_PAGE_FBO_IDLE_MS + 16`) then frees every page buffer.
      for (const until = now + 400; now < until; ) {
        frame((now += 16));
      }
      reader.parkClock();
      if (renderer.pageFboPool.activeSlotCount > 0) {
        expect(renderer.releaseIdlePageFbos(lastPageFboUse + DEFAULT_PAGE_FBO_IDLE_MS + 16)).toBeGreaterThan(0);
      }
      expect(renderer.pageFboPool.activeSlotCount).toBe(0);
      expect(renderer.pageFboPool.allocatedBytes).toBe(0);

      // 3 seconds after the last frame the reader turns the page.
      const inputAt = now + 3000;
      reader.key(step > 0 ? 'ArrowRight' : 'ArrowLeft', false, false, inputAt);
      expect(reader.currentScreen).toBe(from + step);

      // The first frame is 120 ms late and allocates and captures the page buffers again...
      now = inputAt + 120;
      const first = frame(now);
      expect(first.moving).toBe(true);
      expect(first.rerendered).toBe(true);
      expect(renderer.pageFboPool.activeSlotCount).toBeGreaterThanOrEqual(2);
      expect(reader.activeCurl).not.toBeNull();
      const progress = [reader.activeCurl!.geometry.progress];
      expect(progress[0]).toBeLessThan(0.15);

      // ...which makes the next one 90 ms late; then the frames come every 16 ms.
      now += 90;
      let moving = frame(now).moving;
      while (moving) {
        progress.push(reader.activeCurl?.geometry.progress ?? 1);
        moving = frame((now += 16)).moving;
      }
      expect(progress[1]).toBeLessThan(0.45);
      expect(progress.filter((p) => p > 0 && p < 1).length).toBeGreaterThanOrEqual(15);
      for (let at = 1; at < progress.length; at++) {
        expect(progress[at]).toBeGreaterThanOrEqual(progress[at - 1] - 1e-9);
      }
      expect(reader.activeCurl).toBeNull();
      expect(reader.stripPosition).toBe((from + step) * 1016);
    }

    // At rest again: 2 seconds later nothing is left of the page buffers.
    frame((now += 16));
    expect(renderer.releaseIdlePageFbos(lastPageFboUse + DEFAULT_PAGE_FBO_IDLE_MS)).toBeGreaterThan(0);
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);
    renderer.destroy();
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('invalidates cached page FBOs on pageColorFilter / pageContrast / scanGamma changes, syncs filtered paperColor & backdropColor, and preserves 0-byte idle VRAM', () => {
    const audit = createAuditedMockGl({ canvasWidth: 1400, canvasHeight: 900 });
    // Let `readPixels` leave pre-filled fallback bytes intact so `sampleBorderPaperColor` reflects `renderer.currentPaperColor`.
    (audit.gl as unknown as { readPixels: () => void }).readPixels = () => {};

    const widths = new Float32Array([600, 600, 600, 600]);
    const heights = new Float32Array([800, 800, 800, 800]);
    const reader = new Reader(
      { widths, heights, pageLayout: 'TwoPageRight', direction: 'L2R' },
      { devicePixelRatio: 1, comfortableScale: 1.5, prefersReducedMotion: false, pageTurnStyle: 'curl' },
      null,
    );
    reader.resize(1400, 900);
    reader.goToPage(1); // Spread 1 ([1, 2])

    const renderer = new TileRenderer(audit.canvas, 64 * 1024 * 1024, () => {}, () => {});
    const cache = new TileCache(renderer.layers);
    const planner = new FramePlanner(widths, heights, cache);
    const annotator = new Annotator(widths, heights, () => {});

    // 1. Initial capture in default `'none'` mode -> white paper `[1, 1, 1]`
    const initial = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 1, nowMs: 100 },
      1,
      2,
    );
    expect(initial.currLeft?.rerendered).toBe(true);
    expect(initial.currRight?.rerendered).toBe(true);
    expect(initial.currLeft?.slot.paperColor[0]).toBeCloseTo(1, 2);
    const allocatedTexturesAfterFirst = audit.createdTextures.length;

    // Cache hit when nothing changed
    const hit = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 2, nowMs: 116 },
      1,
      2,
    );
    expect(hit.currLeft?.rerendered).toBe(false);
    expect(hit.currRight?.rerendered).toBe(false);

    // No-op `setColorSettings` returns false and preserves FBO cache
    expect(
      renderer.setColorSettings({ pageColorFilter: 'none', pageContrast: 1.0, scanGamma: 1.0 }),
    ).toBe(false);
    const stillHit = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 3, nowMs: 132 },
      1,
      2,
    );
    expect(stillHit.currLeft?.rerendered).toBe(false);

    // 2. Switch to `'dark'` mode -> invalidates cached FBOs in-place (0 leaked/new textures), updates paperColor to ~#161719 charcoal
    expect(
      renderer.setColorSettings({ pageColorFilter: 'dark', pageContrast: 1.0, scanGamma: 1.0 }),
    ).toBe(true);
    expect(renderer.currentBackdropColor).toEqual(deriveBackdropColor('dark'));
    const darkExpectedPaper = deriveFilteredPaperColor({
      pageColorFilter: 'dark',
      pageContrast: 1.0,
      scanGamma: 1.0,
    });

    const darkCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 4, nowMs: 148 },
      1,
      2,
    );
    expect(darkCapture.currLeft?.rerendered).toBe(true);
    expect(darkCapture.currRight?.rerendered).toBe(true);
    expect(audit.createdTextures.length).toBe(allocatedTexturesAfterFirst);
    expect(darkCapture.currLeft?.slot.paperColor[0]).toBeCloseTo(darkExpectedPaper[0], 2);
    expect(darkCapture.currLeft?.slot.paperColor[2]).toBeCloseTo(darkExpectedPaper[2], 2);

    // 3. Switch to `'sepia'` mode, then adjust `pageContrast` and `scanGamma` -> each invalidates & re-renders cleanly
    expect(
      renderer.setColorSettings({ pageColorFilter: 'sepia', pageContrast: 1.0, scanGamma: 1.0 }),
    ).toBe(true);
    const sepiaExpectedPaper = deriveFilteredPaperColor({
      pageColorFilter: 'sepia',
      pageContrast: 1.0,
      scanGamma: 1.0,
    });
    const sepiaCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 5, nowMs: 164 },
      1,
      2,
    );
    expect(sepiaCapture.currLeft?.rerendered).toBe(true);
    expect(sepiaCapture.currLeft?.slot.paperColor[0]).toBeCloseTo(sepiaExpectedPaper[0], 2);
    expect(sepiaCapture.currLeft?.slot.paperColor[2]).toBeCloseTo(sepiaExpectedPaper[2], 2);

    expect(
      renderer.setColorSettings({ pageColorFilter: 'sepia', pageContrast: 1.35, scanGamma: 1.2 }),
    ).toBe(true);
    const tonedCapture = renderer.captureSpreadFbos(
      { reader, widths, heights, cache, planner, annotator, frameNumber: 6, nowMs: 180 },
      1,
      2,
    );
    expect(tonedCapture.currLeft?.rerendered).toBe(true);
    expect(audit.createdTextures.length).toBe(allocatedTexturesAfterFirst);

    const geom = evaluateProgrammaticCurl(0.45, 0.75, true, 'forward', false);
    renderer.renderCurlFrame(tonedCapture, geom);

    // 4. Idle timeout releases all FBO slots down to 0 bytes VRAM, and destroy() leaks 0 GL objects
    expect(renderer.releaseIdlePageFbos(180 + DEFAULT_PAGE_FBO_IDLE_MS)).toBeGreaterThan(0);
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);

    renderer.destroy();
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('invalidates cached page FBOs on autoCrop toggle and CropBox updates, matches flat cropped rects with zero jump across color filters, and disposes to 0 bytes idle VRAM', () => {
    const audit = createAuditedMockGl({ canvasWidth: 1400, canvasHeight: 900 });
    (audit.gl as unknown as { readPixels: () => void }).readPixels = () => {};

    const rawWidths = new Float32Array([600, 600, 600, 600, 600, 600]);
    const rawHeights = new Float32Array([800, 800, 800, 800, 800, 800]);
    const reader = new Reader(
      {
        widths: rawWidths,
        heights: rawHeights,
        pageLayout: 'TwoPageRight',
        direction: 'L2R',
        crops: [
          { page: 1, left: 0.12, top: 0.1, right: 0.92, bottom: 0.9 },
          { page: 2, left: 0.08, top: 0.12, right: 0.88, bottom: 0.88 },
          { page: 3, left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 },
          { page: 4, left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 },
        ],
      },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: false,
        pageTurnStyle: 'curl',
        autoCrop: false,
      },
      null,
    );
    reader.resize(1400, 900);
    reader.goToPage(1); // Spread 1 ([1, 2])

    const renderer = new TileRenderer(audit.canvas, 64 * 1024 * 1024, () => {}, () => {});
    const cache = new TileCache(renderer.layers);
    const cropOf = (p: number) => reader.cropLayout.effectiveCrop(p);
    const planner = new FramePlanner(rawWidths, rawHeights, cache, cropOf);
    const annotator = new Annotator(rawWidths, rawHeights, () => {}, null, cropOf);

    // 1. Capture uncropped spread FBOs (`autoCrop = false`)
    const uncroppedFbos = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 1,
        nowMs: 100,
      },
      1,
      2,
    );
    expect(uncroppedFbos.currLeft?.rerendered).toBe(true);
    expect(uncroppedFbos.currRight?.rerendered).toBe(true);

    // Cache hit before toggling autoCrop
    const hitUncropped = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 2,
        nowMs: 116,
      },
      1,
      2,
    );
    expect(hitUncropped.currLeft?.rerendered).toBe(false);
    expect(hitUncropped.currRight?.rerendered).toBe(false);

    // 2. Toggle `autoCrop = true`: invalidates FBO slots cleanly and captures cropped dimensions matching flat placement (0 px jump)
    const changedOnEnable = reader.setAutoCrop(true);
    expect(changedOnEnable).toEqual([0, 1, 2, 3, 4, 5]);
    renderer.invalidatePageFbos();

    const croppedFbos = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 3,
        nowMs: 132,
      },
      1,
      2,
    );
    expect(croppedFbos.currLeft?.rerendered).toBe(true);
    expect(croppedFbos.currRight?.rerendered).toBe(true);
    expect(croppedFbos.nextLeft?.rerendered).toBe(true);
    expect(croppedFbos.nextRight?.rerendered).toBe(true);

    // Facing pages 1 & 2 share balanced height & width, and curl activeRect matches flat placement with 0 px jump
    expect(croppedFbos.currLeft!.viewportRect.height).toBeCloseTo(
      croppedFbos.currRight!.viewportRect.height,
      5,
    );
    expect(
      croppedFbos.currLeft!.viewportRect.x + croppedFbos.currLeft!.viewportRect.width,
    ).toBeCloseTo(croppedFbos.currRight!.viewportRect.x, 5);

    const startGeom = evaluateProgrammaticCurl(
      0,
      croppedFbos.currRight!.viewportRect.width / croppedFbos.currRight!.viewportRect.height,
      true,
      'forward',
      false,
    );
    const resolvedAtStart = resolveCurlSheets(croppedFbos, startGeom, 1400, 900);
    expect(resolvedAtStart.activeRect).toEqual([
      croppedFbos.currRight!.viewportRect.x,
      croppedFbos.currRight!.viewportRect.y,
      croppedFbos.currRight!.viewportRect.width,
      croppedFbos.currRight!.viewportRect.height,
    ]);

    // 3. Incremental CropBox update on page 3 (`nextLeft`) with oversized full-bleed ink once book envelope has >= 6 samples
    // expands partner page 4 (`nextRight`) to matching height while leaving spread 1 (pages 1 & 2) cached and locking nextSpread FBO rects to currSpread's unified curl frame!
    reader.updatePageCrops([
      { page: 0, left: 0.08, top: 0.1, right: 0.88, bottom: 0.9 },
      { page: 5, left: 0.12, top: 0.1, right: 0.92, bottom: 0.9 },
    ]);
    renderer.invalidatePageFbos();
    renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 3,
        nowMs: 140,
      },
      1,
      2,
    );

    const changedIncremental = reader.updatePageCrops([
      { page: 3, left: 0.04, top: 0.03, right: 0.96, bottom: 0.97 },
    ]);
    expect(changedIncremental).toEqual([3, 4]);
    renderer.invalidatePageFbos(changedIncremental);

    const afterCropUpdate = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 4,
        nowMs: 148,
      },
      1,
      2,
    );
    expect(afterCropUpdate.currLeft?.rerendered).toBe(false);
    expect(afterCropUpdate.currRight?.rerendered).toBe(false);
    expect(afterCropUpdate.nextLeft?.rerendered).toBe(true);
    expect(afterCropUpdate.nextRight?.rerendered).toBe(true);
    // Even though Spread 2 ([3, 4]) expanded to full-bleed height/width, during a curl from Spread 1 -> Spread 2
    // its captured FBO slot rects are strictly locked to Spread 1's unified slot rect & height (0 px overflow)!
    expect(afterCropUpdate.nextLeft!.viewportRect).toEqual(afterCropUpdate.currLeft!.viewportRect);
    expect(afterCropUpdate.nextRight!.viewportRect).toEqual(
      afterCropUpdate.currRight!.viewportRect,
    );

    // 4. Verify compatibility across `'none'`, `'dark'`, and `'sepia'` filters while `autoCrop = true`
    for (const filter of ['dark', 'sepia', 'none'] as const) {
      renderer.setColorSettings({ pageColorFilter: filter, pageContrast: 1.1, scanGamma: 1.05 });
      const filteredFbos = renderer.captureSpreadFbos(
        {
          reader,
          widths: reader.cropLayout.widths,
          heights: reader.cropLayout.heights,
          cache,
          planner,
          annotator,
          frameNumber: 5,
          nowMs: 200,
        },
        1,
        2,
      );
      const expectedPaper = deriveFilteredPaperColor({
        pageColorFilter: filter,
        pageContrast: 1.1,
        scanGamma: 1.05,
      });
      expect(filteredFbos.currLeft?.slot.paperColor[0]).toBeCloseTo(expectedPaper[0], 2);
      expect(renderer.currentBackdropColor).toEqual(deriveBackdropColor(filter));
      renderer.renderCurlFrame(filteredFbos, startGeom);
    }

    // 5. Idle VRAM timer releases 100% of page FBOs to strictly 0 bytes, and destroy() leaks 0 WebGL2 objects
    expect(renderer.releaseIdlePageFbos(200 + DEFAULT_PAGE_FBO_IDLE_MS)).toBe(4);
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);

    renderer.destroy();
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });

  it('enforces strict curl height & slot-rect lock across blank facing pages, full-bleed spreads, and portrait <-> landscape transitions while preserving 0-byte idle VRAM', () => {
    const uniform4fCalls: number[][] = [];
    const audit = createAuditedMockGl({ canvasWidth: 1400, canvasHeight: 900 });
    (audit.gl as unknown as { uniform4f: (_loc: unknown, x: number, y: number, z: number, w: number) => void }).uniform4f = (
      _loc,
      x,
      y,
      z,
      w,
    ) => {
      uniform4fCalls.push([x, y, z, w]);
    };

    // Pages 0..4 are 600x800 portrait (page 2 is blank FULL_CROP_BOX; page 3 is full-bleed); page 5 is a 1200x800 landscape plate!
    const rawWidths = new Float32Array([600, 600, 600, 600, 600, 1200]);
    const rawHeights = new Float32Array([800, 800, 800, 800, 800, 800]);
    const reader = new Reader(
      {
        widths: rawWidths,
        heights: rawHeights,
        pageLayout: 'TwoPageRight',
        direction: 'L2R',
        crops: [
          { page: 0, left: 0.1, top: 0.12, right: 0.86, bottom: 0.88 },
          { page: 1, left: 0.14, top: 0.12, right: 0.9, bottom: 0.88 },
          { page: 2, left: 0, top: 0, right: 1, bottom: 1 }, // Blank facing page!
          { page: 3, left: 0.02, top: 0.02, right: 0.98, bottom: 0.96 }, // Full-bleed oversized spread!
          { page: 4, left: 0.1, top: 0.12, right: 0.86, bottom: 0.88 },
          { page: 5, left: 0.05, top: 0.08, right: 0.95, bottom: 0.92 }, // Landscape fold-out plate!
        ],
      },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: false,
        pageTurnStyle: 'curl',
        autoCrop: true,
      },
      null,
    );
    reader.resize(1400, 900);
    reader.goToPage(1); // Spread 1: [1 (cropped), 2 (blank)]

    const renderer = new TileRenderer(audit.canvas, 64 * 1024 * 1024, () => {}, () => {});
    const cache = new TileCache(renderer.layers);
    const cropOf = (p: number) => reader.cropLayout.effectiveCrop(p);
    const planner = new FramePlanner(rawWidths, rawHeights, cache, cropOf);
    const annotator = new Annotator(rawWidths, rawHeights, () => {}, null, cropOf);

    // 1. Curl from Spread 1 ([1, 2] with blank right page) -> Spread 2 ([3, 4] with full-bleed page 3)
    const spread1To2 = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 1,
        nowMs: 500,
      },
      1,
      2,
    );
    expect(spread1To2.currLeft).not.toBeNull();
    expect(spread1To2.currRight).not.toBeNull();
    expect(spread1To2.nextLeft).not.toBeNull();
    expect(spread1To2.nextRight).not.toBeNull();

    // Blank facing page 2 matches page 1's exact height & topY, and nextSpread ([3, 4]) is locked to the exact same slot rects & height!
    const leftRect = spread1To2.currLeft!.viewportRect;
    const rightRect = spread1To2.currRight!.viewportRect;
    expect(leftRect.y).toBe(rightRect.y);
    expect(leftRect.height).toBe(rightRect.height);
    expect(leftRect.width).toBeCloseTo(rightRect.width, 5);
    expect(spread1To2.nextLeft!.viewportRect).toEqual(leftRect);
    expect(spread1To2.nextRight!.viewportRect).toEqual(rightRect);
    expect(spread1To2.nextLeft!.slot.height).toBe(spread1To2.currLeft!.slot.height);
    expect(spread1To2.nextRight!.slot.height).toBe(spread1To2.currRight!.slot.height);

    uniform4fCalls.length = 0;
    const dragGeom = evaluateProgrammaticCurl(
      0.35,
      rightRect.width / rightRect.height,
      true,
      'forward',
      false,
    );
    renderer.renderCurlFrame(spread1To2, dragGeom);
    // CurlShaderPipeline uploads [uActiveRect, uUnderRect, uStaticOppositeRect] with identical topY and height!
    expect(uniform4fCalls).toHaveLength(3);
    const [uActive, uUnder, uOpp] = uniform4fCalls;
    expect(uUnder[1]).toBe(uActive[1]);
    expect(uUnder[3]).toBe(uActive[3]);
    expect(uOpp[1]).toBe(uActive[1]);
    expect(uOpp[3]).toBe(uActive[3]);

    // 2. Curl from Spread 2 ([3, 4] portrait spread) -> Screen 3 ([5] solo landscape plate) and back!
    const portraitToLandscape = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 2,
        nowMs: 520,
      },
      2,
      3,
    );
    expect(portraitToLandscape.nextRight).not.toBeNull();
    expect(portraitToLandscape.nextRight!.viewportRect).toEqual(
      portraitToLandscape.currRight!.viewportRect,
    );

    const landscapeToPortrait = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 3,
        nowMs: 540,
      },
      3,
      2,
    );
    expect(landscapeToPortrait.currSoloSheet).toBe(true);
    expect(landscapeToPortrait.currLeft).not.toBeNull();
    expect(landscapeToPortrait.nextLeft).not.toBeNull();
    expect(landscapeToPortrait.nextLeft!.viewportRect).toEqual(
      landscapeToPortrait.currLeft!.viewportRect,
    );
    const backGeom = evaluateProgrammaticCurl(0.4, 1.5, false, 'backward', false);
    const resolvedSoloBack = resolveCurlSheets(landscapeToPortrait, backGeom, 1400, 900);
    expect(resolvedSoloBack.effectiveSpread).toBe(false);
    expect(resolvedSoloBack.front?.pageIndex).toBe(5);
    expect(resolvedSoloBack.under).not.toBeNull();

    // Single-page mode cross-class curl (cropped 600x800 portrait page 4 -> 1200x800 landscape page 5) also locks `next` to `curr`'s exact rect!
    reader.setSpreads('single');
    renderer.invalidatePageFbos();
    const singleCrossClass = renderer.captureSpreadFbos(
      {
        reader,
        widths: reader.cropLayout.widths,
        heights: reader.cropLayout.heights,
        cache,
        planner,
        annotator,
        frameNumber: 4,
        nowMs: 560,
      },
      4,
      5,
    );
    expect(singleCrossClass.doubleSpread).toBe(false);
    expect(singleCrossClass.curr).not.toBeNull();
    expect(singleCrossClass.next).not.toBeNull();
    expect(singleCrossClass.next!.viewportRect).toEqual(singleCrossClass.curr!.viewportRect);
    expect(singleCrossClass.next!.slot.height).toBe(singleCrossClass.curr!.slot.height);

    // 3. Idle release returns PageFboPool to strictly 0 bytes VRAM, and destroy() leaks 0 WebGL2 objects
    expect(renderer.releaseIdlePageFbos(560 + DEFAULT_PAGE_FBO_IDLE_MS)).toBeGreaterThan(0);
    expect(renderer.pageFboPool.activeSlotCount).toBe(0);
    expect(renderer.pageFboPool.allocatedBytes).toBe(0);

    renderer.destroy();
    expect(audit.liveTextureIds()).toEqual([]);
    expect(audit.liveFboIds()).toEqual([]);
  });
});
