/**
 * Decides what to draw this frame and which tiles are still missing.
 *
 * This is where "zero blank frames" is guaranteed. The camera and the choice of what to draw are
 * made here, together, on the compositor's own thread, so there is no moment when a page has moved
 * but its content has not been mounted yet. Each visible page always gets a paper plate with its
 * exact geometry, then the best tiles available on top of it:
 *
 *   1. tiles at exactly the scale it is shown at, drawn pixel for pixel;
 *   2. otherwise, tiles of another scale, cut to fit and resampled by the GPU: a finer scale when
 *      zooming out, a coarser one when zooming in, the whole-page placeholder as a last resort.
 *      That looks soft for a moment, but correct;
 *   3. nothing, leaving the plate visible for a moment.
 *
 * Scales are not powers of two, so a tile of another scale rarely lines up with the grid of the
 * one wanted. Each visible tile is covered by whichever tiles of the fallback scale overlap it,
 * each cut to the overlap.
 */

import { TILE_SIZE } from '../protocol';
import { type CropBox, FULL_CROP_BOX } from './crop';
import type { TileCache } from './tile-cache';
import { clampScaleToPage, placeholderScale, quantizeScale, scaleFactor, tileCount } from './tiles';
import type { PlacedPages } from './view';

export interface QuadSink {
  plate(x: number, y: number, width: number, height: number): void;
  tile(
    x: number,
    y: number,
    width: number,
    height: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    layer: number,
  ): void;
}

export interface FrameCounters {
  /** Pages at least partly on screen. */
  visiblePages: number;
  /** Plates drawn. Anything other than `visiblePages` would be a blank-frame bug. */
  plates: number;
  /** Visible tile positions at the scale each page is shown at. */
  tilesVisible: number;
  /** ...drawn sharp, at exactly that scale. */
  exact: number;
  /** ...drawn from a tile of another scale. */
  fallback: number;
  /** ...with nothing available, so the plate shows through. */
  uncovered: number;
}

/** A tile the compositor would like, flattened so that planning allocates nothing. */
export class TileList {
  readonly pages: Uint32Array;
  readonly scales: Uint32Array;
  readonly columns: Uint32Array;
  readonly rows: Uint32Array;
  readonly priorities: Float32Array;
  length = 0;

  constructor(readonly capacity: number) {
    this.pages = new Uint32Array(capacity);
    this.scales = new Uint32Array(capacity);
    this.columns = new Uint32Array(capacity);
    this.rows = new Uint32Array(capacity);
    this.priorities = new Float32Array(capacity);
  }

  add(page: number, scale: number, x: number, y: number, priority: number): void {
    if (this.length < this.capacity) {
      const at = this.length++;
      this.pages[at] = page;
      this.scales[at] = scale;
      this.columns[at] = x;
      this.rows[at] = y;
      this.priorities[at] = priority;
    }
  }

  clear(): void {
    this.length = 0;
  }
}

/** Fallback scales further than this from the one wanted cost more quads than they are worth. */
const MAX_FINER_RATIO = 4;

/**
 * A page is drawn at exactly its tiles' scale, so that every texel lands on one pixel. At a reading
 * scale, quantizing moves it by a few hundredths of a percent, which nobody sees. A page whose
 * tiles are further off than a tenth of a percent is drawn at its own scale and resampled: one too
 * large for a grid at that scale, whose tiles had to be coarser, or a thumbnail so small that one
 * step of the scale is a visible part of it.
 */
function settledScale(pixelsPerPoint: number, target: number): number {
  const exact = scaleFactor(target);
  return Math.abs(exact - pixelsPerPoint) <= pixelsPerPoint * 1e-3 ? exact : pixelsPerPoint;
}

/** The scale tiles are wanted at for a page shown at `pixelsPerPoint`. */
export function wantedScale(pixelsPerPoint: number, widthPt: number, heightPt: number): number {
  return clampScaleToPage(quantizeScale(pixelsPerPoint), widthPt, heightPt);
}

export class FramePlanner {
  readonly counters: FrameCounters = {
    visiblePages: 0,
    plates: 0,
    tilesVisible: 0,
    exact: 0,
    fallback: 0,
    uncovered: 0,
  };
  /** Whole-page placeholders missing for visible pages. */
  readonly missingPlaceholders = new TileList(256);
  /** Visible pages, lowest first, for looking ahead from. */
  firstVisiblePage = 0;
  lastVisiblePage = -1;

  constructor(
    private readonly widths: Float32Array,
    private readonly heights: Float32Array,
    private readonly cache: TileCache,
    private readonly cropOf: (page: number) => CropBox = () => FULL_CROP_BOX,
  ) {}

  /** Plans one frame from where the pages are now. */
  plan(
    frame: number,
    placed: PlacedPages,
    viewWidth: number,
    viewHeight: number,
    sink: QuadSink,
  ): void {
    const { counters } = this;
    counters.visiblePages = 0;
    counters.plates = 0;
    counters.tilesVisible = 0;
    counters.exact = 0;
    counters.fallback = 0;
    counters.uncovered = 0;
    this.missingPlaceholders.clear();
    this.firstVisiblePage = Number.MAX_SAFE_INTEGER;
    this.lastVisiblePage = -1;

    for (let at = 0; at < placed.count; at++) {
      const page = placed.pages[at];
      const rawWidthPt = this.widths[page];
      const rawHeightPt = this.heights[page];
      const crop = this.cropOf(page);
      const cropLeftPt = crop.left * rawWidthPt;
      const cropTopPt = crop.top * rawHeightPt;
      const cropRightPt = crop.right * rawWidthPt;
      const cropBottomPt = crop.bottom * rawHeightPt;
      const cropWidthPt = cropRightPt - cropLeftPt;
      const cropHeightPt = cropBottomPt - cropTopPt;
      const target = wantedScale(placed.scales[at], rawWidthPt, rawHeightPt);
      const scale = settledScale(placed.scales[at], target);
      // Whole device pixels keep text crisp, and every tile of a page derives its position from
      // the same rounded corner, so tiles can never crack apart.
      const pageX = Math.round(placed.x[at]);
      const pageY = Math.round(placed.y[at]);
      const width = cropWidthPt * scale;
      const height = cropHeightPt * scale;
      if (pageX >= viewWidth || pageY >= viewHeight || pageX + width <= 0 || pageY + height <= 0) {
        continue;
      }
      counters.visiblePages++;
      this.firstVisiblePage = Math.min(this.firstVisiblePage, page);
      this.lastVisiblePage = Math.max(this.lastVisiblePage, page);
      sink.plate(pageX, pageY, width, height);
      counters.plates++;

      const placeholder = Math.min(placeholderScale(rawWidthPt, rawHeightPt), target);
      if (this.cache.find(page, placeholder, 0, 0) < 0) {
        this.missingPlaceholders.add(page, placeholder, 0, 0, 0);
      }
      this.drawPage(
        frame,
        page,
        pageX,
        pageY,
        cropLeftPt,
        cropTopPt,
        cropRightPt,
        cropBottomPt,
        scale,
        target,
        viewWidth,
        viewHeight,
        sink,
      );
    }
    if (this.lastVisiblePage < 0) {
      this.firstVisiblePage = 0;
    }
  }

  private drawPage(
    frame: number,
    page: number,
    cropX: number,
    cropY: number,
    cropLeftPt: number,
    cropTopPt: number,
    cropRightPt: number,
    cropBottomPt: number,
    scale: number,
    target: number,
    viewWidth: number,
    viewHeight: number,
    sink: QuadSink,
  ): void {
    const { counters } = this;
    const rawWidthPt = this.widths[page];
    const rawHeightPt = this.heights[page];
    const originX = cropX - cropLeftPt * scale;
    const originY = cropY - cropTopPt * scale;
    // Points along one tile's edge at the wanted scale.
    const span = TILE_SIZE / scaleFactor(target);
    const tileDevice = span * scale;
    const columns = tileCount(rawWidthPt, target);
    const rows = tileCount(rawHeightPt, target);
    const firstColumn = Math.max(
      0,
      Math.floor(-originX / tileDevice),
      Math.floor(cropLeftPt / span),
    );
    const lastColumn = Math.min(
      columns - 1,
      Math.floor((viewWidth - 1 - originX) / tileDevice),
      Math.ceil(cropRightPt / span) - 1,
    );
    const firstRow = Math.max(
      0,
      Math.floor(-originY / tileDevice),
      Math.floor(cropTopPt / span),
    );
    const lastRow = Math.min(
      rows - 1,
      Math.floor((viewHeight - 1 - originY) / tileDevice),
      Math.ceil(cropBottomPt / span) - 1,
    );
    const scales = this.cache.scalesOf(page);

    for (let y = firstRow; y <= lastRow; y++) {
      const rawTileTop = y * span;
      const rawTileBottom = Math.min(rawHeightPt, rawTileTop + span);
      const top = Math.max(cropTopPt, rawTileTop);
      const bottom = Math.min(cropBottomPt, rawTileBottom);
      if (bottom - top <= 1e-4) {
        continue;
      }
      for (let x = firstColumn; x <= lastColumn; x++) {
        const rawTileLeft = x * span;
        const rawTileRight = Math.min(rawWidthPt, rawTileLeft + span);
        const left = Math.max(cropLeftPt, rawTileLeft);
        const right = Math.min(cropRightPt, rawTileRight);
        if (right - left <= 1e-4) {
          continue;
        }
        counters.tilesVisible++;

        const layer = this.cache.find(page, target, x, y);
        if (layer >= 0) {
          this.cache.touch(layer, frame);
          sink.tile(
            originX + left * scale,
            originY + top * scale,
            (right - left) * scale,
            (bottom - top) * scale,
            (left - rawTileLeft) / span,
            (top - rawTileTop) / span,
            (right - rawTileLeft) / span,
            (bottom - rawTileTop) / span,
            layer,
          );
          counters.exact++;
          continue;
        }
        const covered = this.drawFallback(
          frame,
          page,
          scales,
          target,
          left,
          top,
          right,
          bottom,
          originX,
          originY,
          scale,
          sink,
        );
        if (covered) {
          counters.fallback++;
        } else {
          counters.uncovered++;
        }
      }
    }
  }

  /**
   * Covers the region `[left, right) × [top, bottom)` of a page, in points, from one other scale
   * that has every tile the region needs. Finer scales first, nearest first, then coarser ones.
   */
  private drawFallback(
    frame: number,
    page: number,
    scales: readonly number[],
    target: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    pageX: number,
    pageY: number,
    scale: number,
    sink: QuadSink,
  ): boolean {
    // Ascending, so finer ones are at the end: walk those first from the nearest, then the rest.
    let split = scales.length;
    while (split > 0 && scales[split - 1] > target) {
      split--;
    }
    for (let at = split; at < scales.length; at++) {
      if (scales[at] > target * MAX_FINER_RATIO) {
        break;
      }
      if (this.cover(frame, page, scales[at], left, top, right, bottom, pageX, pageY, scale, sink)) {
        return true;
      }
    }
    for (let at = split - 1; at >= 0; at--) {
      const source = scales[at];
      if (
        source !== target &&
        this.cover(frame, page, source, left, top, right, bottom, pageX, pageY, scale, sink)
      ) {
        return true;
      }
    }
    return false;
  }

  private cover(
    frame: number,
    page: number,
    source: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    pageX: number,
    pageY: number,
    scale: number,
    sink: QuadSink,
  ): boolean {
    const span = TILE_SIZE / scaleFactor(source);
    const lastColumn = tileCount(this.widths[page], source) - 1;
    const lastRow = tileCount(this.heights[page], source) - 1;
    const firstX = Math.min(lastColumn, Math.floor(left / span));
    const lastX = Math.min(lastColumn, Math.ceil(right / span) - 1);
    const firstY = Math.min(lastRow, Math.floor(top / span));
    const lastY = Math.min(lastRow, Math.ceil(bottom / span) - 1);
    // All or nothing: half a fallback would leave a hole that looks like a bug.
    for (let y = firstY; y <= lastY; y++) {
      for (let x = firstX; x <= lastX; x++) {
        if (this.cache.find(page, source, x, y) < 0) {
          return false;
        }
      }
    }
    for (let y = firstY; y <= lastY; y++) {
      for (let x = firstX; x <= lastX; x++) {
        const layer = this.cache.find(page, source, x, y);
        this.cache.touch(layer, frame);
        const cutLeft = Math.max(left, x * span);
        const cutTop = Math.max(top, y * span);
        const cutRight = Math.min(right, (x + 1) * span);
        const cutBottom = Math.min(bottom, (y + 1) * span);
        sink.tile(
          pageX + cutLeft * scale,
          pageY + cutTop * scale,
          (cutRight - cutLeft) * scale,
          (cutBottom - cutTop) * scale,
          (cutLeft - x * span) / span,
          (cutTop - y * span) / span,
          (cutRight - x * span) / span,
          (cutBottom - y * span) / span,
          layer,
        );
      }
    }
    return true;
  }

  /**
   * Lists the tiles at the wanted scale that `placed` would show and the cache does not have,
   * nearest the viewport's centre first (offset by `priorityOffset` so `+1` and `-1` neighbour
   * spreads maintain deterministic band ordering). Returns the total number of display-scale tile
   * cells covered by `placed` (both resident and missing) for `--tile-budget-mb` accounting.
   */
  collectWanted(
    placed: PlacedPages,
    viewWidth: number,
    viewHeight: number,
    out: TileList,
    priorityOffset = 0,
  ): number {
    const centreX = viewWidth / 2;
    const centreY = viewHeight / 2;
    let totalCells = 0;
    for (let at = 0; at < placed.count; at++) {
      const page = placed.pages[at];
      const scale = placed.scales[at];
      const rawWidthPt = this.widths[page];
      const rawHeightPt = this.heights[page];
      const crop = this.cropOf(page);
      const cropLeftPt = crop.left * rawWidthPt;
      const cropTopPt = crop.top * rawHeightPt;
      const cropRightPt = crop.right * rawWidthPt;
      const cropBottomPt = crop.bottom * rawHeightPt;
      const pageX = Math.round(placed.x[at]);
      const pageY = Math.round(placed.y[at]);
      const cropWidthPx = (cropRightPt - cropLeftPt) * scale;
      const cropHeightPx = (cropBottomPt - cropTopPt) * scale;
      if (
        pageX >= viewWidth ||
        pageY >= viewHeight ||
        pageX + cropWidthPx <= 0 ||
        pageY + cropHeightPx <= 0
      ) {
        continue;
      }
      const originX = pageX - cropLeftPt * scale;
      const originY = pageY - cropTopPt * scale;
      const target = wantedScale(scale, rawWidthPt, rawHeightPt);
      const span = TILE_SIZE / scaleFactor(target);
      const tileDevice = span * scale;
      const columns = tileCount(rawWidthPt, target);
      const rows = tileCount(rawHeightPt, target);
      const firstColumn = Math.max(
        0,
        Math.floor(-originX / tileDevice),
        Math.floor(cropLeftPt / span),
      );
      const lastColumn = Math.min(
        columns - 1,
        Math.floor((viewWidth - 1 - originX) / tileDevice),
        Math.ceil(cropRightPt / span) - 1,
      );
      const firstRow = Math.max(
        0,
        Math.floor(-originY / tileDevice),
        Math.floor(cropTopPt / span),
      );
      const lastRow = Math.min(
        rows - 1,
        Math.floor((viewHeight - 1 - originY) / tileDevice),
        Math.ceil(cropBottomPt / span) - 1,
      );
      for (let y = firstRow; y <= lastRow; y++) {
        const top = Math.max(cropTopPt, y * span);
        const bottom = Math.min(cropBottomPt, Math.min(rawHeightPt, (y + 1) * span));
        if (bottom - top <= 1e-4) {
          continue;
        }
        for (let x = firstColumn; x <= lastColumn; x++) {
          const left = Math.max(cropLeftPt, x * span);
          const right = Math.min(cropRightPt, Math.min(rawWidthPt, (x + 1) * span));
          if (right - left <= 1e-4) {
            continue;
          }
          totalCells++;
          if (this.cache.find(page, target, x, y) >= 0) {
            continue;
          }
          const middleX = originX + (left + right) * 0.5 * scale;
          const middleY = originY + (top + bottom) * 0.5 * scale;
          out.add(
            page,
            target,
            x,
            y,
            priorityOffset + Math.abs(middleX - centreX) + Math.abs(middleY - centreY),
          );
        }
      }
    }
    return totalCells;
  }

  /**
   * Emits a single page's paper plate and best resident tiles (exact scale first, then finer or
   * coarser fallback) in local `[0, 0, widthPx, heightPx]` coordinates for offscreen FBO capture,
   * clipped to `cropOf(page)` without mutating the main frame's `counters` or `missingPlaceholders`.
   */
  renderPageLocal(
    frame: number,
    page: number,
    widthPx: number,
    heightPx: number,
    sink: QuadSink,
    sourceScale?: number,
    offsetX = 0,
    offsetY = 0,
  ): { exact: number; fallback: number; uncovered: number } {
    if (page < 0 || page >= this.widths.length || widthPx <= 0 || heightPx <= 0) {
      return { exact: 0, fallback: 0, uncovered: 0 };
    }
    const rawWidthPt = Math.max(1, this.widths[page]);
    const rawHeightPt = Math.max(1, this.heights[page]);
    const crop = this.cropOf(page);
    const cropLeftPt = crop.left * rawWidthPt;
    const cropTopPt = crop.top * rawHeightPt;
    const cropRightPt = crop.right * rawWidthPt;
    const cropBottomPt = crop.bottom * rawHeightPt;
    const cropWidthPt = Math.max(1e-3, cropRightPt - cropLeftPt);
    const cropHeightPt = Math.max(1e-3, cropBottomPt - cropTopPt);
    const scaleX = widthPx / cropWidthPt;
    const scaleY = heightPx / cropHeightPt;
    const pixelsPerPoint = sourceScale !== undefined && sourceScale > 0 ? sourceScale : scaleX;
    const target = wantedScale(pixelsPerPoint, rawWidthPt, rawHeightPt);
    const span = TILE_SIZE / scaleFactor(target);
    const columns = tileCount(rawWidthPt, target);
    const rows = tileCount(rawHeightPt, target);
    const firstColumn = Math.max(0, Math.min(columns - 1, Math.floor(cropLeftPt / span)));
    const lastColumn = Math.min(columns - 1, Math.ceil(cropRightPt / span) - 1);
    const firstRow = Math.max(0, Math.min(rows - 1, Math.floor(cropTopPt / span)));
    const lastRow = Math.min(rows - 1, Math.ceil(cropBottomPt / span) - 1);
    const scales = this.cache.scalesOf(page);

    sink.plate(offsetX, offsetY, widthPx, heightPx);

    let exact = 0;
    let fallback = 0;
    let uncovered = 0;

    for (let y = firstRow; y <= lastRow; y++) {
      const rawTileTop = y * span;
      const rawTileBottom = Math.min(rawHeightPt, rawTileTop + span);
      const top = Math.max(cropTopPt, rawTileTop);
      const bottom = Math.min(cropBottomPt, rawTileBottom);
      if (bottom - top <= 1e-4) {
        continue;
      }
      for (let x = firstColumn; x <= lastColumn; x++) {
        const rawTileLeft = x * span;
        const rawTileRight = Math.min(rawWidthPt, rawTileLeft + span);
        const left = Math.max(cropLeftPt, rawTileLeft);
        const right = Math.min(cropRightPt, rawTileRight);
        if (right - left <= 1e-4) {
          continue;
        }
        const layer = this.cache.find(page, target, x, y);
        if (layer >= 0) {
          this.cache.touch(layer, frame);
          sink.tile(
            offsetX + (left - cropLeftPt) * scaleX,
            offsetY + (top - cropTopPt) * scaleY,
            (right - left) * scaleX,
            (bottom - top) * scaleY,
            (left - rawTileLeft) / span,
            (top - rawTileTop) / span,
            (right - rawTileLeft) / span,
            (bottom - rawTileTop) / span,
            layer,
          );
          exact++;
          continue;
        }
        if (
          this.drawLocalFallback(
            frame,
            page,
            scales,
            target,
            left,
            top,
            right,
            bottom,
            cropLeftPt,
            cropTopPt,
            scaleX,
            scaleY,
            offsetX,
            offsetY,
            sink,
          )
        ) {
          fallback++;
        } else {
          uncovered++;
        }
      }
    }

    return { exact, fallback, uncovered };
  }

  private drawLocalFallback(
    frame: number,
    page: number,
    scales: readonly number[],
    target: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    cropLeftPt: number,
    cropTopPt: number,
    scaleX: number,
    scaleY: number,
    offsetX: number,
    offsetY: number,
    sink: QuadSink,
  ): boolean {
    let split = scales.length;
    while (split > 0 && scales[split - 1] > target) {
      split--;
    }
    for (let at = split; at < scales.length; at++) {
      if (scales[at] > target * MAX_FINER_RATIO) {
        break;
      }
      if (
        this.coverLocal(
          frame,
          page,
          scales[at],
          left,
          top,
          right,
          bottom,
          cropLeftPt,
          cropTopPt,
          scaleX,
          scaleY,
          offsetX,
          offsetY,
          sink,
        )
      ) {
        return true;
      }
    }
    for (let at = split - 1; at >= 0; at--) {
      const source = scales[at];
      if (
        source !== target &&
        this.coverLocal(
          frame,
          page,
          source,
          left,
          top,
          right,
          bottom,
          cropLeftPt,
          cropTopPt,
          scaleX,
          scaleY,
          offsetX,
          offsetY,
          sink,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private coverLocal(
    frame: number,
    page: number,
    source: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    cropLeftPt: number,
    cropTopPt: number,
    scaleX: number,
    scaleY: number,
    offsetX: number,
    offsetY: number,
    sink: QuadSink,
  ): boolean {
    const span = TILE_SIZE / scaleFactor(source);
    const lastColumn = tileCount(this.widths[page], source) - 1;
    const lastRow = tileCount(this.heights[page], source) - 1;
    const firstX = Math.min(lastColumn, Math.floor(left / span));
    const lastX = Math.min(lastColumn, Math.ceil(right / span) - 1);
    const firstY = Math.min(lastRow, Math.floor(top / span));
    const lastY = Math.min(lastRow, Math.ceil(bottom / span) - 1);
    for (let y = firstY; y <= lastY; y++) {
      for (let x = firstX; x <= lastX; x++) {
        if (this.cache.find(page, source, x, y) < 0) {
          return false;
        }
      }
    }
    for (let y = firstY; y <= lastY; y++) {
      for (let x = firstX; x <= lastX; x++) {
        const layer = this.cache.find(page, source, x, y);
        this.cache.touch(layer, frame);
        const cutLeft = Math.max(left, x * span);
        const cutTop = Math.max(top, y * span);
        const cutRight = Math.min(right, (x + 1) * span);
        const cutBottom = Math.min(bottom, (y + 1) * span);
        sink.tile(
          offsetX + (cutLeft - cropLeftPt) * scaleX,
          offsetY + (cutTop - cropTopPt) * scaleY,
          (cutRight - cutLeft) * scaleX,
          (cutBottom - cutTop) * scaleY,
          (cutLeft - x * span) / span,
          (cutTop - y * span) / span,
          (cutRight - x * span) / span,
          (cutBottom - y * span) / span,
          layer,
        );
      }
    }
    return true;
  }
}
