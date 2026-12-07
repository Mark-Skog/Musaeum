/**
 * Managed pool of up to 6 offscreen WebGL2 page framebuffers (`RGBA8`, `LINEAR`, `CLAMP_TO_EDGE`,
 * single mip level) for physical page-curl transitions:
 * - Single-page mode: up to 2 base slots (`curr`, `next`) + 1 overlay slot during fast riffle.
 * - Double-spread mode: up to 4 base slots (`currLeft`, `currRight`, `nextLeft`, `nextRight`) + up
 *   to 2 overlay slots (`overlay0`, `overlay1`) when 2 leaves are simultaneously in flight, reusing
 *   any page already resident by `pageIndex`.
 *
 * Each slot caches a fully composited page (tiles + `Annotator` highlights, underlines, boxes and
 * strokes in local FBO coordinates) along with its dominant border `paperColor`. Idle slots are
 * deterministically freed after `DEFAULT_PAGE_FBO_IDLE_MS` (2000 ms) so static reading holds
 * strictly 0 bytes of FBO VRAM, and `destroy()` deletes every `WebGLTexture` and `WebGLFramebuffer`.
 */

import { BLANK } from './spreads';
import type { Annotator } from './annotator';
import type { FramePlanner } from './frame-planner';
import type { Reader } from './reader';
import type { TileRenderer } from './renderer';
import type { TileCache } from './tile-cache';
import { PlacedPages } from './view';

export const MAX_PAGE_FBO_SLOTS = 6;
export const MAX_PAGE_FBO_DIMENSION = 4096;
export const DEFAULT_PAGE_FBO_IDLE_MS = 2000;

export const DEFAULT_PAGE_PAPER_COLOR: readonly [number, number, number] = [1, 1, 1];

export type PageFboSlotId =
  | 'curr'
  | 'next'
  | 'currLeft'
  | 'currRight'
  | 'nextLeft'
  | 'nextRight'
  | 'overlay0'
  | 'overlay1';

export interface PageRectCss {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PageFboSlot {
  slot: PageFboSlotId;
  fbo: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
  pageIndex: number;
  revisionKey: string;
  lastUsedAt: number;
  paperColor: [number, number, number];
}

export interface PageFboDrawContext {
  readonly slot: PageFboSlotId;
  readonly fbo: WebGLFramebuffer;
  readonly texture: WebGLTexture;
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly clearColor: readonly [number, number, number];
}

export interface RenderPageToFboOptions {
  readonly revisionKey?: string;
  readonly nowMs?: number;
  /** Main canvas viewport `[x, y, width, height]` restored after offscreen rendering. */
  readonly mainViewport?: readonly [number, number, number, number];
  /** Main canvas clear color `[r, g, b, a]` restored after offscreen rendering. */
  readonly restoreClearColor?: readonly [number, number, number, number];
  /** Initial paper color used to clear the FBO before tiles are drawn. */
  readonly initialPaperColor?: readonly [number, number, number];
  /** When true and `(pageIndex, width, height, revisionKey)` match, skips GPU re-rendering. */
  readonly skipIfCurrent?: boolean;
  /** Resident page indices needed by an accompanying overlay leaf (evacuated to overlay slots instead of overwritten). */
  readonly preservePages?: ReadonlySet<number>;
}

/** Maps logical single/spread/overlay slot names onto at most 6 physical pool indices `[0..5]`. */
function physicalSlotIndex(slot: PageFboSlotId): 0 | 1 | 2 | 3 | 4 | 5 {
  switch (slot) {
    case 'curr':
    case 'currLeft':
      return 0;
    case 'currRight':
      return 1;
    case 'next':
    case 'nextLeft':
      return 2;
    case 'nextRight':
      return 3;
    case 'overlay0':
      return 4;
    case 'overlay1':
      return 5;
  }
}

function isSinglePageSlot(slot: PageFboSlotId): boolean {
  return slot === 'curr' || slot === 'next';
}

/** Queries the safe texture dimension ceiling `Math.min(gl.MAX_TEXTURE_SIZE, 4096)`. */
export function queryMaxPageFboDimension(gl: WebGL2RenderingContext): number {
  const raw =
    typeof gl.getParameter === 'function' && typeof gl.MAX_TEXTURE_SIZE === 'number'
      ? gl.getParameter(gl.MAX_TEXTURE_SIZE)
      : MAX_PAGE_FBO_DIMENSION;
  const gpuLimit =
    typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : MAX_PAGE_FBO_DIMENSION;
  return Math.max(1, Math.min(gpuLimit, MAX_PAGE_FBO_DIMENSION));
}

/**
 * Computes physical FBO pixel dimensions from CSS rect + DPR, preserving aspect ratio while
 * clamping both axes to `maxDimension` (`<= 4096`) to protect VRAM on 4K/HiDPI monitors.
 */
export function resolvePageFboDimensions(
  pageRectCss: PageRectCss,
  dpr: number,
  maxDimension: number,
): { width: number; height: number } {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const limit = Math.max(1, Math.floor(maxDimension));
  const rawWidth = Math.max(1, Math.round(Math.max(1, pageRectCss.width) * safeDpr));
  const rawHeight = Math.max(1, Math.round(Math.max(1, pageRectCss.height) * safeDpr));
  const scale = Math.min(1, limit / Math.max(rawWidth, rawHeight));
  return {
    width: Math.max(1, Math.min(limit, Math.round(rawWidth * scale))),
    height: Math.max(1, Math.min(limit, Math.round(rawHeight * scale))),
  };
}

/**
 * Samples 8 inset border points (4 corners + 4 mid-edges) from the currently bound framebuffer and
 * computes an outlier-resistant interquartile mean RGB in `[0..1]` so dark pages never flash white
 * on their reverse side while ignoring corner page numbers or thin border rules.
 */
export function sampleBorderPaperColor(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  fallback: readonly [number, number, number] = DEFAULT_PAGE_PAPER_COLOR,
): [number, number, number] {
  if (typeof gl.readPixels !== 'function' || width < 1 || height < 1) {
    return [fallback[0], fallback[1], fallback[2]];
  }
  const insetX = Math.min(Math.max(0, width - 1), Math.max(1, Math.floor(width * 0.02)));
  const insetY = Math.min(Math.max(0, height - 1), Math.max(1, Math.floor(height * 0.02)));
  const rightX = Math.max(0, width - 1 - insetX);
  const topY = Math.max(0, height - 1 - insetY);
  const midX = Math.floor((width - 1) / 2);
  const midY = Math.floor((height - 1) / 2);

  const points: readonly [number, number][] = [
    [insetX, insetY],
    [rightX, insetY],
    [insetX, topY],
    [rightX, topY],
    [midX, insetY],
    [midX, topY],
    [insetX, midY],
    [rightX, midY],
  ];

  const pixel = new Uint8Array(4);
  const samples: { r: number; g: number; b: number; lum: number }[] = [];
  const fr = Math.round(Math.min(1, Math.max(0, fallback[0])) * 255);
  const fg = Math.round(Math.min(1, Math.max(0, fallback[1])) * 255);
  const fb = Math.round(Math.min(1, Math.max(0, fallback[2])) * 255);

  for (const [x, y] of points) {
    // Pre-fill with fallback bytes so no-op unit-test mocks preserve `fallback` cleanly.
    pixel[0] = fr;
    pixel[1] = fg;
    pixel[2] = fb;
    pixel[3] = 255;
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const r = pixel[0] / 255;
    const g = pixel[1] / 255;
    const b = pixel[2] / 255;
    samples.push({ r, g, b, lum: 0.299 * r + 0.587 * g + 0.114 * b });
  }

  samples.sort((a, b) => a.lum - b.lum);
  // Interquartile mean of the middle 4 samples rejects dark ink glyphs and bright corner badges.
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 2; i < 6; i++) {
    sumR += samples[i].r;
    sumG += samples[i].g;
    sumB += samples[i].b;
  }
  return [sumR / 4, sumG / 4, sumB / 4];
}

export type DrawTilesAndAnnotationsCallback = (
  context: PageFboDrawContext,
) => [number, number, number] | void;

export class PageFboPool {
  private readonly slots: (PageFboSlot | null)[] = [null, null, null, null, null, null];
  private readonly maxDimension: number;
  private destroyed = false;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.maxDimension = queryMaxPageFboDimension(gl);
  }

  /** Maximum physical side length allowed for any page FBO texture (`<= 4096`). */
  get maxTextureDimension(): number {
    return this.maxDimension;
  }

  /** Number of currently allocated GPU framebuffers/textures (`0..6`). */
  get activeSlotCount(): number {
    let count = 0;
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      if (this.slots[i] !== null) {
        count++;
      }
    }
    return count;
  }

  /** Exact RGBA8 VRAM bytes currently held by active page FBO textures (`0` at rest). */
  get allocatedBytes(): number {
    let bytes = 0;
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      const entry = this.slots[i];
      if (entry !== null) {
        bytes += entry.width * entry.height * 4;
      }
    }
    return bytes;
  }

  /** Returns the active slot if allocated under `slotId`, or `null`. */
  getSlot(slotId: PageFboSlotId): PageFboSlot | null {
    const entry = this.slots[physicalSlotIndex(slotId)];
    return entry !== null && entry.slot === slotId ? entry : null;
  }

  /**
   * Finds any resident slot (`0..5`) already holding `pageIndex` at the exact physical size and
   * `revisionKey`, updating its `lastUsedAt` timestamp so overlay leaves reuse base slots for free.
   */
  findResidentSlot(
    pageIndex: number,
    pageRectCss: PageRectCss,
    dpr: number,
    revisionKey: string,
    nowMs: number,
  ): PageFboSlot | null {
    if (this.destroyed) {
      return null;
    }
    const { width, height } = resolvePageFboDimensions(pageRectCss, dpr, this.maxDimension);
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      const entry = this.slots[i];
      if (
        entry !== null &&
        entry.pageIndex === pageIndex &&
        entry.width === width &&
        entry.height === height &&
        entry.revisionKey === revisionKey
      ) {
        entry.lastUsedAt = nowMs;
        return entry;
      }
    }
    return null;
  }

  /**
   * Renders `pageIndex` (tiles + `Annotator` marks in local `[0..width, 0..height]` coordinates)
   * into `slot`, reallocating the `RGBA8` texture only when physical dimensions change, and
   * deterministically restoring the default framebuffer (`null`) and main viewport.
   */
  renderPageToFbo(
    slot: PageFboSlotId,
    pageIndex: number,
    pageRectCss: PageRectCss,
    dpr: number,
    drawTilesAndAnnotations: DrawTilesAndAnnotationsCallback,
    options?: RenderPageToFboOptions,
  ): PageFboSlot {
    if (this.destroyed) {
      throw new Error('PageFboPool has been destroyed');
    }
    // Single-page base mode uses slots 0 & 2; free double-spread partner slots 1 & 3.
    if (isSinglePageSlot(slot)) {
      this.releasePhysicalSlot(1);
      this.releasePhysicalSlot(3);
    }

    const nowMs = options?.nowMs ?? (typeof performance !== 'undefined' ? performance.now() : 0);
    const revisionKey = options?.revisionKey ?? `${pageIndex}`;
    const { width, height } = resolvePageFboDimensions(pageRectCss, dpr, this.maxDimension);
    const index = physicalSlotIndex(slot);
    let existing = this.slots[index];

    if (options?.skipIfCurrent === true) {
      if (
        existing !== null &&
        existing.slot === slot &&
        existing.pageIndex === pageIndex &&
        existing.width === width &&
        existing.height === height &&
        existing.revisionKey === revisionKey
      ) {
        existing.lastUsedAt = nowMs;
        return existing;
      }

      // Reuse any other physical slot `0..5` that already holds the exact rendered page in O(1)
      // without issuing GPU draw calls (e.g. `next` -> `curr` across consecutive riffle turns).
      for (let otherIdx = 0; otherIdx < MAX_PAGE_FBO_SLOTS; otherIdx++) {
        if (otherIdx === index) {
          continue;
        }
        const other = this.slots[otherIdx];
        if (
          other !== null &&
          other.pageIndex === pageIndex &&
          other.width === width &&
          other.height === height &&
          other.revisionKey === revisionKey
        ) {
          const prevOtherSlot = other.slot;
          this.slots[index] = other;
          this.slots[otherIdx] = existing;
          other.slot = slot;
          other.lastUsedAt = nowMs;
          if (existing !== null) {
            existing.slot = prevOtherSlot;
          }
          return other;
        }
      }
    }

    // Before overwriting a base slot whose resident page is still needed by `overlayCurl`,
    // evacuate it into an available `overlay0` / `overlay1` slot so Pass 2 reuses it for free.
    const preserve = options?.preservePages;
    existing = this.slots[index];
    if (
      index < 4 &&
      existing !== null &&
      existing.pageIndex !== pageIndex &&
      preserve !== undefined &&
      preserve.has(existing.pageIndex)
    ) {
      for (const ovIdx of [4, 5] as const) {
        const ovSlotId: PageFboSlotId = ovIdx === 4 ? 'overlay0' : 'overlay1';
        const ovEntry = this.slots[ovIdx];
        if (ovEntry === null) {
          existing.slot = ovSlotId;
          this.slots[ovIdx] = existing;
          this.slots[index] = null;
          break;
        }
        if (!preserve.has(ovEntry.pageIndex) && ovEntry.pageIndex !== pageIndex) {
          existing.slot = ovSlotId;
          this.slots[ovIdx] = existing;
          this.slots[index] = ovEntry;
          break;
        }
      }
    }

    const { gl } = this;
    const prevViewport = options?.mainViewport ?? this.readCurrentViewport(width, height);
    const target = this.ensureSlot(index, slot, width, height, pageIndex, revisionKey, nowMs);
    const clear = options?.initialPaperColor ?? DEFAULT_PAGE_PAPER_COLOR;

    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, width, height);
    gl.clearColor(clear[0], clear[1], clear[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    try {
      const providedPaper = drawTilesAndAnnotations({
        slot,
        fbo: target.fbo,
        texture: target.texture,
        pageIndex,
        width,
        height,
        clearColor: clear,
      });

      if (providedPaper !== undefined) {
        target.paperColor = [providedPaper[0], providedPaper[1], providedPaper[2]];
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        target.paperColor = sampleBorderPaperColor(gl, width, height, clear);
      }
      target.slot = slot;
      target.pageIndex = pageIndex;
      target.revisionKey = revisionKey;
      target.lastUsedAt = nowMs;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      if (options?.restoreClearColor !== undefined) {
        const rc = options.restoreClearColor;
        gl.clearColor(rc[0], rc[1], rc[2], rc[3]);
      }
    }

    return target;
  }

  /**
   * Releases any FBOs and textures unused for at least `idleTimeoutMs` (default `2000` ms),
   * guaranteeing `0 bytes` of residual FBO VRAM during static reading.
   */
  releaseIdle(nowMs: number, idleTimeoutMs = DEFAULT_PAGE_FBO_IDLE_MS): number {
    if (this.destroyed) {
      return 0;
    }
    let released = 0;
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      const entry = this.slots[i];
      if (entry !== null && nowMs - entry.lastUsedAt >= idleTimeoutMs) {
        this.releasePhysicalSlot(i);
        released++;
      }
    }
    return released;
  }

  /** Drops stale JS handles after `webglcontextlost` without issuing GL calls on dead objects. */
  resetAfterContextLoss(): void {
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      this.slots[i] = null;
    }
  }

  /**
   * Invalidates cached page FBO contents for specific `pages` (e.g. when incremental `CropBox`
   * bounds arrive or rebalance a spread) without leaking or reallocating WebGL2 objects.
   */
  invalidatePages(pages: Iterable<number>): void {
    if (this.destroyed) {
      return;
    }
    const affected = pages instanceof Set ? pages : new Set(pages);
    if (affected.size === 0) {
      return;
    }
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      const entry = this.slots[i];
      if (entry !== null && affected.has(entry.pageIndex)) {
        entry.pageIndex = -1;
        entry.revisionKey = '';
      }
    }
  }

  /**
   * Invalidates all cached page FBO contents (e.g. when `pageColorFilter`, `pageContrast`,
   * `scanGamma`, or `autoCrop` changes) without leaking or reallocating GPU textures, forcing the
   * next curl frame to re-render while preserving the 2-second idle VRAM release schedule.
   */
  invalidateAll(): void {
    if (this.destroyed) {
      return;
    }
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      const entry = this.slots[i];
      if (entry !== null) {
        entry.pageIndex = -1;
        entry.revisionKey = '';
      }
    }
  }

  /** Explicitly deletes 100% of allocated `WebGLTexture` and `WebGLFramebuffer` objects. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    for (let i = 0; i < MAX_PAGE_FBO_SLOTS; i++) {
      this.releasePhysicalSlot(i);
    }
  }

  private ensureSlot(
    index: 0 | 1 | 2 | 3 | 4 | 5,
    slot: PageFboSlotId,
    width: number,
    height: number,
    pageIndex: number,
    revisionKey: string,
    nowMs: number,
  ): PageFboSlot {
    const { gl } = this;
    const existing = this.slots[index];
    if (existing !== null) {
      if (existing.width !== width || existing.height !== height) {
        gl.deleteTexture(existing.texture);
        const nextTexture = this.allocateTexture(width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, existing.fbo);
        gl.framebufferTexture2D(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_2D,
          nextTexture,
          0,
        );
        existing.texture = nextTexture;
        existing.width = width;
        existing.height = height;
      }
      existing.slot = slot;
      existing.pageIndex = pageIndex;
      existing.revisionKey = revisionKey;
      existing.lastUsedAt = nowMs;
      return existing;
    }

    const fbo = gl.createFramebuffer();
    if (fbo === null) {
      throw new Error('could not create a page WebGLFramebuffer');
    }
    const texture = this.allocateTexture(width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

    const created: PageFboSlot = {
      slot,
      fbo,
      texture,
      width,
      height,
      pageIndex,
      revisionKey,
      lastUsedAt: nowMs,
      paperColor: [
        DEFAULT_PAGE_PAPER_COLOR[0],
        DEFAULT_PAGE_PAPER_COLOR[1],
        DEFAULT_PAGE_PAPER_COLOR[2],
      ],
    };
    this.slots[index] = created;
    return created;
  }

  private allocateTexture(width: number, height: number): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    if (texture === null) {
      throw new Error('could not create a page WebGLTexture');
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  private releasePhysicalSlot(index: number): void {
    const entry = this.slots[index];
    if (entry === null) {
      return;
    }
    this.slots[index] = null;
    this.gl.deleteTexture(entry.texture);
    this.gl.deleteFramebuffer(entry.fbo);
  }

  private readCurrentViewport(
    fallbackWidth: number,
    fallbackHeight: number,
  ): [number, number, number, number] {
    if (typeof this.gl.getParameter === 'function' && typeof this.gl.VIEWPORT === 'number') {
      const vp = this.gl.getParameter(this.gl.VIEWPORT) as ArrayLike<number> | null;
      if (vp !== null && vp !== undefined && typeof vp[2] === 'number' && typeof vp[3] === 'number') {
        return [vp[0] ?? 0, vp[1] ?? 0, vp[2], vp[3]];
      }
    }
    return [0, 0, fallbackWidth, fallbackHeight];
  }
}

export interface CapturedPageFbo {
  readonly slot: PageFboSlot;
  readonly pageIndex: number;
  /** Viewport placement of this page in device pixels when its spread is at rest (`slotLeft = 0`). */
  readonly viewportRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** True when GPU draw calls ran (first capture, size change, sharper tile arrival, or mark edit). */
  readonly rerendered: boolean;
}

export interface CapturedSpreadFbos {
  readonly doubleSpread: boolean;
  readonly currSpreadIndex: number;
  readonly nextSpreadIndex: number | null;
  readonly curr: CapturedPageFbo | null;
  readonly next: CapturedPageFbo | null;
  readonly currLeft: CapturedPageFbo | null;
  readonly currRight: CapturedPageFbo | null;
  readonly nextLeft: CapturedPageFbo | null;
  readonly nextRight: CapturedPageFbo | null;
}

export interface SpreadFboCaptureDeps {
  readonly reader: Reader;
  readonly widths: Float32Array;
  readonly heights: Float32Array;
  readonly cache: TileCache;
  readonly planner: FramePlanner;
  readonly annotator: Annotator;
  readonly renderer: TileRenderer;
  readonly frameNumber: number;
  readonly nowMs?: number;
}

const OVERLAY_SLOT_IDS: readonly ['overlay0', 'overlay1'] = ['overlay0', 'overlay1'];

const capturePlacedScratch = new PlacedPages(8);

/**
 * Captures (or incrementally refreshes) offscreen page FBOs for `currSpreadIndex` and optional
 * `nextSpreadIndex`. Automatically re-renders any slot whose resident `TileCache` revision or
 * `Annotator` overlay revision changed (e.g. when a higher-resolution tile arrives mid-drag).
 *
 * When `options?.overlay === true` (Pass 2 upper leaf during 2-leaf riffle), reuses any page
 * already resident in slots `0..5` by `pageIndex` and allocates uncached upper-leaf pages into
 * `overlay0` / `overlay1` without clobbering Pass 1's base slots `0..3`.
 */
export function captureSpreadFbos(
  deps: SpreadFboCaptureDeps,
  currSpreadIndex: number,
  nextSpreadIndex?: number | null,
  options?: { overlay?: boolean; preservePages?: ReadonlySet<number> },
): CapturedSpreadFbos {
  const { reader, widths, heights, cache, planner, annotator, renderer, frameNumber } = deps;
  const nowMs = deps.nowMs ?? (typeof performance !== 'undefined' ? performance.now() : 0);
  const overlayMode = options?.overlay === true;
  const preservePages = options?.preservePages;
  const rows = reader.spreadRows;
  const validNext =
    nextSpreadIndex !== undefined &&
    nextSpreadIndex !== null &&
    nextSpreadIndex >= 0 &&
    nextSpreadIndex < rows.length &&
    nextSpreadIndex !== currSpreadIndex
      ? nextSpreadIndex
      : null;

  if (currSpreadIndex < 0 || currSpreadIndex >= rows.length) {
    return {
      doubleSpread: false,
      currSpreadIndex,
      nextSpreadIndex: validNext,
      curr: null,
      next: null,
      currLeft: null,
      currRight: null,
      nextLeft: null,
      nextRight: null,
    };
  }

  const currRow = rows[currSpreadIndex];
  const nextRow = validNext !== null ? rows[validNext] : null;
  const doubleSpread =
    currRow.slots.length > 1 || (nextRow !== null && nextRow.slots.length > 1);
  const dpr = reader.devicePixelRatio;
  const effWidths = reader.cropLayout?.widths ?? widths;
  const effHeights = reader.cropLayout?.heights ?? heights;
  let overlayCursor = 0;

  const captureSlotForPage = (
    preferredSlotId: PageFboSlotId,
    pageIndex: number,
    placed: PlacedPages,
  ): CapturedPageFbo | null => {
    if (pageIndex === BLANK || pageIndex < 0 || pageIndex >= effWidths.length) {
      return null;
    }
    let foundAt = -1;
    for (let i = 0; i < placed.count; i++) {
      if (placed.pages[i] === pageIndex) {
        foundAt = i;
        break;
      }
    }
    if (foundAt < 0) {
      return null;
    }
    const scale = placed.scales[foundAt];
    const vpX = Math.round(placed.x[foundAt]);
    const vpY = Math.round(placed.y[foundAt]);
    const vpW = effWidths[pageIndex] * scale;
    const vpH = effHeights[pageIndex] * scale;
    const pageRectCss: PageRectCss = {
      x: vpX / dpr,
      y: vpY / dpr,
      width: vpW / dpr,
      height: vpH / dpr,
    };
    const cropRev = reader.cropLayout?.pageCropRevision(pageIndex) ?? 0;
    const revisionKey = `${pageIndex}:t${cache.pageRevision(pageIndex)}:a${annotator.pageOverlayRevision(pageIndex)}:c${renderer.colorFilterKey}:k${cropRev}`;

    if (overlayMode) {
      const resident = renderer.pageFboPool.findResidentSlot(
        pageIndex,
        pageRectCss,
        dpr,
        revisionKey,
        nowMs,
      );
      if (resident !== null) {
        return {
          slot: resident,
          pageIndex,
          viewportRect: { x: vpX, y: vpY, width: vpW, height: vpH },
          rerendered: false,
        };
      }
      if (overlayCursor >= OVERLAY_SLOT_IDS.length) {
        return null;
      }
    }

    const targetSlotId: PageFboSlotId = overlayMode
      ? OVERLAY_SLOT_IDS[overlayCursor++]
      : preferredSlotId;

    let drew = false;
    const slot = renderer.renderPageToFbo(
      targetSlotId,
      pageIndex,
      pageRectCss,
      dpr,
      (sink, fboW, fboH) => {
        drew = true;
        const unclamped = Math.abs(fboW - vpW) <= 1.5 && Math.abs(fboH - vpH) <= 1.5;
        const tileScale = unclamped
          ? scale
          : Math.min(
              fboW / Math.max(1, effWidths[pageIndex]),
              fboH / Math.max(1, effHeights[pageIndex]),
            );
        const stats = planner.renderPageLocal(frameNumber, pageIndex, fboW, fboH, sink, tileScale);
        annotator.drawPageLocal(sink, pageIndex, fboW, fboH);
        return stats.exact > 0 || stats.fallback > 0;
      },
      { revisionKey, nowMs, skipIfCurrent: true, preservePages },
    );
    return {
      slot,
      pageIndex,
      viewportRect: { x: vpX, y: vpY, width: vpW, height: vpH },
      rerendered: drew,
    };
  };

  if (!doubleSpread) {
    capturePlacedScratch.clear();
    reader.placeScreenAt(currSpreadIndex, capturePlacedScratch);
    const curr = captureSlotForPage('curr', currRow.slots[0] ?? BLANK, capturePlacedScratch);

    // Overlay pass in single-page mode never samples uUnderTex; only capture `next` if already
    // resident or an overlay slot remains free.
    let next: CapturedPageFbo | null = null;
    if (!overlayMode && validNext !== null && nextRow !== null) {
      capturePlacedScratch.clear();
      reader.placeScreenAt(validNext, capturePlacedScratch);
      next = captureSlotForPage('next', nextRow.slots[0] ?? BLANK, capturePlacedScratch);
    }

    return {
      doubleSpread: false,
      currSpreadIndex,
      nextSpreadIndex: validNext,
      curr,
      next,
      currLeft: null,
      currRight: null,
      nextLeft: null,
      nextRight: null,
    };
  }

  capturePlacedScratch.clear();
  reader.placeScreenAt(currSpreadIndex, capturePlacedScratch);
  const currLeft = captureSlotForPage('currLeft', currRow.slots[0] ?? BLANK, capturePlacedScratch);
  const currRight =
    currRow.slots.length > 1
      ? captureSlotForPage('currRight', currRow.slots[1] ?? BLANK, capturePlacedScratch)
      : null;

  let nextLeft: CapturedPageFbo | null = null;
  let nextRight: CapturedPageFbo | null = null;
  if (validNext !== null && nextRow !== null) {
    capturePlacedScratch.clear();
    reader.placeScreenAt(validNext, capturePlacedScratch);
    nextLeft = captureSlotForPage('nextLeft', nextRow.slots[0] ?? BLANK, capturePlacedScratch);
    if (nextRow.slots.length > 1) {
      nextRight = captureSlotForPage('nextRight', nextRow.slots[1] ?? BLANK, capturePlacedScratch);
    }
  }

  return {
    doubleSpread: true,
    currSpreadIndex,
    nextSpreadIndex: validNext,
    curr: null,
    next: null,
    currLeft,
    currRight,
    nextLeft,
    nextRight,
  };
}
