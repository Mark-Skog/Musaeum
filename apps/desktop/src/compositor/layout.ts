/**
 * The host's page-size table and non-destructive Smart Auto-Crop logical layout derivation.
 *
 * Groups pages into raw uncropped size classes (`±3%` tolerance), derives a robust book-wide outer
 * parity envelope (verso/left vs recto/right in double-spread mode; pooled in single-page mode) so
 * body spreads maintain uniform geometry and apparent font scale from cover to cover, lets blank or
 * not-yet-cropped pages inherit their size class's parity envelope, slides the uniform window to
 * frame slightly shifted scans without changing dimensions, expands only for genuine oversized /
 * full-bleed content while keeping facing spread heights strictly equal, and stabilizes against
 * `< 0.5%` progressive background batch jitter once `>= 12` samples are known.
 */

import { GEOMETRY_MAGIC } from '../protocol';
import {
  computeRobustCropEnvelope,
  type CropBox,
  cropBoxesEqual,
  expandIntervalWithinUnit,
  FULL_CROP_BOX,
  harmonizeParityEnvelopes,
  isFullCropBox,
  mirrorCropBoxHorizontally,
  type PageCropEntry,
  sanitizeCropBox,
  slideWindowToContainInk,
} from './crop';
import {
  BLANK,
  buildRows,
  isLandscape,
  planSpreads,
  type ReadingDirection,
  type Row,
  type SpreadPlan,
} from './spreads';

/** Raw page dimensions within `±3%` share the same uniform crop size class. */
const SIZE_CLASS_TOLERANCE = 0.03;
/** Minimum non-full samples in a size class before progressive `< 0.5%` jitter hysteresis engages. */
const STABILIZE_MIN_SAMPLES = 12;
/** Envelope coordinate delta threshold (`0.5%`) ignored once a size class has stabilized. */
const ENVELOPE_JITTER_THRESHOLD = 0.005;
const MIN_EFFECTIVE_SPAN = 0.05;

interface RawSizeClass {
  readonly index: number;
  readonly refWidth: number;
  readonly refHeight: number;
  readonly landscape: boolean;
  readonly pages: number[];
  canonWidthPt: number;
  canonHeightPt: number;
}

interface ClassEnvelopeState {
  doubleMode: boolean;
  firstPageAlone: boolean;
  direction: ReadingDirection;
  sampleCount: number;
  verso: CropBox;
  recto: CropBox;
  single: CropBox;
  widthPt: number;
  heightPt: number;
}

function maxCropBoxDelta(a: CropBox, b: CropBox): number {
  return Math.max(
    Math.abs(a.left - b.left),
    Math.abs(a.top - b.top),
    Math.abs(a.right - b.right),
    Math.abs(a.bottom - b.bottom),
  );
}

function clampEffectiveBox(left: number, top: number, right: number, bottom: number): CropBox {
  const l = Math.min(1, Math.max(0, left));
  const t = Math.min(1, Math.max(0, top));
  const r = Math.min(1, Math.max(0, right));
  const b = Math.min(1, Math.max(0, bottom));
  if (r - l < MIN_EFFECTIVE_SPAN || b - t < MIN_EFFECTIVE_SPAN) {
    return FULL_CROP_BOX;
  }
  const box: CropBox = { left: l, top: t, right: r, bottom: b };
  return isFullCropBox(box) ? FULL_CROP_BOX : box;
}

function buildSizeClasses(
  rawWidths: Float32Array,
  rawHeights: Float32Array,
): { classes: RawSizeClass[]; classOfPage: Int32Array } {
  const count = rawWidths.length;
  const classes: RawSizeClass[] = [];
  const classOfPage = new Int32Array(count);

  for (let page = 0; page < count; page++) {
    const w = rawWidths[page];
    const h = rawHeights[page];
    const land = isLandscape(w, h);
    let matched = -1;
    for (let c = 0; c < classes.length; c++) {
      const cls = classes[c];
      if (
        cls.landscape === land &&
        Math.abs(w - cls.refWidth) <= SIZE_CLASS_TOLERANCE * Math.max(w, cls.refWidth, 1e-6) &&
        Math.abs(h - cls.refHeight) <= SIZE_CLASS_TOLERANCE * Math.max(h, cls.refHeight, 1e-6)
      ) {
        matched = c;
        break;
      }
    }
    if (matched < 0) {
      matched = classes.length;
      classes.push({
        index: matched,
        refWidth: w,
        refHeight: h,
        landscape: land,
        pages: [page],
        canonWidthPt: w,
        canonHeightPt: h,
      });
    } else {
      classes[matched].pages.push(page);
    }
    classOfPage[page] = matched;
  }

  for (const cls of classes) {
    let sumW = 0;
    let sumH = 0;
    for (const p of cls.pages) {
      sumW += rawWidths[p];
      sumH += rawHeights[p];
    }
    const n = Math.max(1, cls.pages.length);
    cls.canonWidthPt = sumW / n;
    cls.canonHeightPt = sumH / n;
  }

  return { classes, classOfPage };
}

/** Decodes the host's page-size table into `[width, height]` pairs, in points. */
export function parseGeometry(bytes: ArrayBuffer): Float32Array {
  if (bytes.byteLength < 8) {
    throw new Error('geometry table is too short');
  }
  const header = new DataView(bytes);
  if (header.getUint32(0, true) !== GEOMETRY_MAGIC) {
    throw new Error('geometry table has a bad magic number');
  }
  const count = header.getUint32(4, true);
  if (bytes.byteLength !== 8 + count * 8) {
    throw new Error('geometry table length does not match its page count');
  }
  return new Float32Array(bytes, 8, count * 2);
}

export interface PageCropLayoutOptions {
  readonly autoCrop?: boolean;
  readonly crops?: readonly PageCropEntry[] | null;
  readonly plan?: SpreadPlan;
}

export class PageCropLayout {
  readonly pageCount: number;
  readonly rawWidths: Float32Array;
  readonly rawHeights: Float32Array;
  /** Effective logical widths in points (cropped when `autoCrop` is ON, uncropped when OFF). */
  readonly widths: Float32Array;
  /** Effective logical heights in points (cropped when `autoCrop` is ON, uncropped when OFF). */
  readonly heights: Float32Array;

  private readonly rawCrops: CropBox[];
  private readonly effectiveCrops: CropBox[];
  private readonly pageParityEnvelopes: CropBox[];
  private readonly cropRevisions: Uint32Array;
  private readonly sizeClasses: RawSizeClass[];
  private readonly sizeClassOfPage: Int32Array;
  private readonly stabilizedEnvelopes: (ClassEnvelopeState | null)[];
  private layoutRevision = 0;
  private autoCropEnabled: boolean;
  private currentPlan: SpreadPlan;
  private currentRows: Row[] = [];

  constructor(
    rawWidths: Float32Array,
    rawHeights: Float32Array,
    options?: PageCropLayoutOptions,
  ) {
    this.pageCount = rawWidths.length;
    this.rawWidths = rawWidths;
    this.rawHeights = rawHeights;
    this.widths = new Float32Array(rawWidths);
    this.heights = new Float32Array(rawHeights);
    this.rawCrops = new Array<CropBox>(this.pageCount).fill(FULL_CROP_BOX);
    this.effectiveCrops = new Array<CropBox>(this.pageCount).fill(FULL_CROP_BOX);
    this.pageParityEnvelopes = new Array<CropBox>(this.pageCount).fill(FULL_CROP_BOX);
    this.cropRevisions = new Uint32Array(this.pageCount);

    const bucketed = buildSizeClasses(rawWidths, rawHeights);
    this.sizeClasses = bucketed.classes;
    this.sizeClassOfPage = bucketed.classOfPage;
    this.stabilizedEnvelopes = new Array<ClassEnvelopeState | null>(this.sizeClasses.length).fill(
      null,
    );

    this.autoCropEnabled = options?.autoCrop === true;
    this.currentPlan = options?.plan ?? planSpreads('auto', null, null);

    if (options?.crops !== undefined && options.crops !== null) {
      for (const entry of options.crops) {
        if (Number.isInteger(entry.page) && entry.page >= 0 && entry.page < this.pageCount) {
          this.rawCrops[entry.page] = sanitizeCropBox(entry);
        }
      }
    }
    this.recompute();
  }

  get autoCrop(): boolean {
    return this.autoCropEnabled;
  }

  get revision(): number {
    return this.layoutRevision;
  }

  get rows(): Row[] {
    return this.currentRows;
  }

  /** Number of distinct raw uncropped page size classes (`±3%` bucketing). */
  get sizeClassCount(): number {
    return this.sizeClasses.length;
  }

  /** Raw size-class bucket index (`0 <= idx < sizeClassCount`) for `page`, or `-1` out of range. */
  sizeClassOf(page: number): number {
    if (page < 0 || page >= this.pageCount) {
      return -1;
    }
    return this.sizeClassOfPage[page];
  }

  /** Uniform book-wide parity envelope `CropBox` active for `page` (`FULL_CROP_BOX` when `autoCrop` is OFF). */
  parityEnvelope(page: number): CropBox {
    if (!this.autoCropEnabled || page < 0 || page >= this.pageCount) {
      return FULL_CROP_BOX;
    }
    return this.pageParityEnvelopes[page];
  }

  /** Number of pages currently rendered with a non-full effective `CropBox`. */
  get croppedPageCount(): number {
    if (!this.autoCropEnabled) {
      return 0;
    }
    let count = 0;
    for (let i = 0; i < this.pageCount; i++) {
      if (!isFullCropBox(this.effectiveCrops[i])) {
        count++;
      }
    }
    return count;
  }

  /** Sanitized raw detected `CropBox` for `page`, whether `autoCrop` is currently ON or OFF. */
  rawCrop(page: number): CropBox {
    if (page < 0 || page >= this.pageCount) {
      return FULL_CROP_BOX;
    }
    return this.rawCrops[page];
  }

  /** Effective `CropBox` for `page` (`FULL_CROP_BOX` when `autoCrop` is OFF, uniform parity-derived when ON). */
  effectiveCrop(page: number): CropBox {
    if (!this.autoCropEnabled || page < 0 || page >= this.pageCount) {
      return FULL_CROP_BOX;
    }
    return this.effectiveCrops[page];
  }

  /** Monotonic per-page counter incremented whenever `effectiveCrop(page)` changes. */
  pageCropRevision(page: number): number {
    if (page < 0 || page >= this.pageCount) {
      return 0;
    }
    return this.cropRevisions[page];
  }

  /** Toggles `autoCrop` and recomputes effective dimensions/rows, returning affected page indices. */
  setAutoCrop(on: boolean): number[] {
    if (on === this.autoCropEnabled) {
      return [];
    }
    this.autoCropEnabled = on;
    this.stabilizedEnvelopes.fill(null);
    return this.recompute();
  }

  /**
   * Stores sanitized per-page `CropBox` bounds; if `autoCrop` is ON, recomputes uniform parity
   * envelopes and effective dimensions, returning every page index whose effective `CropBox` changed.
   */
  updateCrops(entries: readonly PageCropEntry[]): number[] {
    let anyRawUpdated = false;
    for (const entry of entries) {
      const page = entry.page;
      if (!Number.isInteger(page) || page < 0 || page >= this.pageCount) {
        continue;
      }
      const sanitized = sanitizeCropBox(entry);
      if (!cropBoxesEqual(this.rawCrops[page], sanitized)) {
        this.rawCrops[page] = sanitized;
        anyRawUpdated = true;
      }
    }
    if (!anyRawUpdated || !this.autoCropEnabled) {
      return [];
    }
    return this.recompute();
  }

  /** Rebuilds rows and effective uniform parity crops for `plan`, returning rows and changed pages. */
  rebuildForPlan(plan: SpreadPlan): { rows: Row[]; changedPages: number[] } {
    this.currentPlan = plan;
    this.stabilizedEnvelopes.fill(null);
    const changedPages = this.recompute();
    return { rows: this.currentRows, changedPages };
  }

  private computeClassEnvelopes(
    baseRows: readonly Row[],
    slotParity: Uint8Array,
  ): ClassEnvelopeState[] {
    // Assign slot parity: 0 = single/pooled, 1 = left (verso), 2 = right (recto).
    for (const row of baseRows) {
      if (this.currentPlan.double && row.slots.length === 2) {
        const leftPage = row.slots[0];
        const rightPage = row.slots[1];
        if (leftPage !== BLANK) {
          slotParity[leftPage] = 1;
        }
        if (rightPage !== BLANK) {
          slotParity[rightPage] = 2;
        }
      } else {
        for (const page of row.pages) {
          slotParity[page] = 0;
        }
      }
    }

    const envelopes: ClassEnvelopeState[] = new Array<ClassEnvelopeState>(this.sizeClasses.length);
    for (let c = 0; c < this.sizeClasses.length; c++) {
      const cls = this.sizeClasses[c];
      const leftSamples: CropBox[] = [];
      const rightSamples: CropBox[] = [];
      const pooledSamples: CropBox[] = [];
      let hasParitySlots = false;

      for (const page of cls.pages) {
        const parity = slotParity[page];
        if (parity === 1 || parity === 2) {
          hasParitySlots = true;
        }
        const raw = this.rawCrops[page];
        if (isFullCropBox(raw)) {
          continue;
        }
        pooledSamples.push(raw);
        if (parity === 1) {
          leftSamples.push(raw);
        } else if (parity === 2) {
          rightSamples.push(raw);
        }
      }

      const totalNonFull = pooledSamples.length;
      if (totalNonFull === 0) {
        this.stabilizedEnvelopes[c] = null;
        envelopes[c] = {
          doubleMode: this.currentPlan.double,
          firstPageAlone: this.currentPlan.firstPageAlone,
          direction: this.currentPlan.direction,
          sampleCount: 0,
          verso: FULL_CROP_BOX,
          recto: FULL_CROP_BOX,
          single: FULL_CROP_BOX,
          widthPt: cls.canonWidthPt,
          heightPt: cls.canonHeightPt,
        };
        continue;
      }

      const allowTrim = totalNonFull >= 6;
      let verso: CropBox;
      let recto: CropBox;
      let single: CropBox;
      let widthPt: number;
      let heightPt: number;

      if (hasParitySlots && (leftSamples.length > 0 || rightSamples.length > 0)) {
        const versoRaw =
          leftSamples.length > 0 ? computeRobustCropEnvelope(leftSamples, allowTrim) : null;
        const rectoRaw =
          rightSamples.length > 0 ? computeRobustCropEnvelope(rightSamples, allowTrim) : null;
        const harmonized = harmonizeParityEnvelopes(versoRaw, rectoRaw);
        verso = harmonized.verso;
        recto = harmonized.recto;
        single = computeRobustCropEnvelope(pooledSamples);
        const full = isFullCropBox(verso);
        widthPt = full ? cls.canonWidthPt : (verso.right - verso.left) * cls.canonWidthPt;
        heightPt = full ? cls.canonHeightPt : (verso.bottom - verso.top) * cls.canonHeightPt;
      } else {
        single = computeRobustCropEnvelope(pooledSamples);
        verso = single;
        recto = single;
        const full = isFullCropBox(single);
        widthPt = full ? cls.canonWidthPt : (single.right - single.left) * cls.canonWidthPt;
        heightPt = full ? cls.canonHeightPt : (single.bottom - single.top) * cls.canonHeightPt;
      }

      const candidate: ClassEnvelopeState = {
        doubleMode: this.currentPlan.double,
        firstPageAlone: this.currentPlan.firstPageAlone,
        direction: this.currentPlan.direction,
        sampleCount: totalNonFull,
        verso,
        recto,
        single,
        widthPt,
        heightPt,
      };

      const prev = this.stabilizedEnvelopes[c];
      if (
        prev !== null &&
        prev.doubleMode === candidate.doubleMode &&
        prev.firstPageAlone === candidate.firstPageAlone &&
        prev.direction === candidate.direction &&
        prev.sampleCount >= STABILIZE_MIN_SAMPLES &&
        totalNonFull >= STABILIZE_MIN_SAMPLES
      ) {
        const delta = Math.max(
          maxCropBoxDelta(prev.verso, candidate.verso),
          maxCropBoxDelta(prev.recto, candidate.recto),
          maxCropBoxDelta(prev.single, candidate.single),
        );
        if (delta < ENVELOPE_JITTER_THRESHOLD) {
          prev.sampleCount = totalNonFull;
          envelopes[c] = prev;
          continue;
        }
      }

      this.stabilizedEnvelopes[c] = candidate;
      envelopes[c] = candidate;
    }

    return envelopes;
  }

  private recompute(): number[] {
    // Pairing and landscape classification always use raw uncropped geometry so portrait pages never
    // flip into solo landscape rows when top/bottom margins are trimmed more than left/right.
    const baseRows = buildRows(this.rawWidths, this.rawHeights, this.currentPlan);
    const nextEffective = new Array<CropBox>(this.pageCount).fill(FULL_CROP_BOX);

    if (this.autoCropEnabled && this.pageCount > 0) {
      const slotParity = new Uint8Array(this.pageCount);
      const classEnvelopes = this.computeClassEnvelopes(baseRows, slotParity);

      for (let page = 0; page < this.pageCount; page++) {
        const clsIdx = this.sizeClassOfPage[page];
        const env = classEnvelopes[clsIdx];
        const parity = slotParity[page];
        const parityBox = parity === 1 ? env.verso : parity === 2 ? env.recto : env.single;
        this.pageParityEnvelopes[page] = parityBox;

        if (isFullCropBox(parityBox)) {
          nextEffective[page] = FULL_CROP_BOX;
          continue;
        }

        const rawW = Math.max(1e-3, this.rawWidths[page]);
        const rawH = Math.max(1e-3, this.rawHeights[page]);
        const targetWUv = Math.min(1, env.widthPt / rawW);
        const targetHUv = Math.min(1, env.heightPt / rawH);
        const raw = this.rawCrops[page];

        if (isFullCropBox(raw)) {
          // Blank, not-yet-cropped, or edge-artifact fallback pages inherit the size class's
          // uniform parity envelope so they match the book's exact cropped dimensions.
          const [left, right] =
            Math.abs(parityBox.right - parityBox.left - targetWUv) <= 1e-7
              ? [parityBox.left, parityBox.right]
              : expandIntervalWithinUnit(parityBox.left, parityBox.right, targetWUv);
          const [top, bottom] =
            Math.abs(parityBox.bottom - parityBox.top - targetHUv) <= 1e-7
              ? [parityBox.top, parityBox.bottom]
              : expandIntervalWithinUnit(parityBox.top, parityBox.bottom, targetHUv);
          nextEffective[page] = clampEffectiveBox(left, top, right, bottom);
        } else {
          // Slide uniform `(W_env, H_env)` window to frame shifted scans without changing size,
          // expanding only if actual detected ink span strictly exceeds the envelope span.
          const [left, right] = slideWindowToContainInk(
            parityBox.left,
            parityBox.right,
            raw.left,
            raw.right,
            targetWUv,
          );
          const [top, bottom] = slideWindowToContainInk(
            parityBox.top,
            parityBox.bottom,
            raw.top,
            raw.bottom,
            targetHUv,
          );
          nextEffective[page] = clampEffectiveBox(left, top, right, bottom);
        }
      }

      // Harmonize every 2-page spread row so facing pages NEVER have mismatched heights (including
      // when one page triggers the oversized full-bleed guard or crosses an uncropped size class).
      for (const row of baseRows) {
        if (row.slots.length === 2 && row.slots[0] !== BLANK && row.slots[1] !== BLANK) {
          const leftPage = row.slots[0];
          const rightPage = row.slots[1];
          let cL = nextEffective[leftPage];
          let cR = nextEffective[rightPage];
          const lFull = isFullCropBox(cL);
          const rFull = isFullCropBox(cR);

          if (lFull && !rFull) {
            cL = mirrorCropBoxHorizontally(cR);
            nextEffective[leftPage] = cL;
          } else if (rFull && !lFull) {
            cR = mirrorCropBoxHorizontally(cL);
            nextEffective[rightPage] = cR;
          }

          const rawHL = Math.max(1e-3, this.rawHeights[leftPage]);
          const rawHR = Math.max(1e-3, this.rawHeights[rightPage]);
          const hLPt = (cL.bottom - cL.top) * rawHL;
          const hRPt = (cR.bottom - cR.top) * rawHR;

          if (Math.abs(hLPt - hRPt) > 1e-4) {
            const sharedHeightPt = Math.max(hLPt, hRPt);
            if (hLPt < sharedHeightPt) {
              const neededHUv = Math.min(1, sharedHeightPt / rawHL);
              const [nTop, nBot] = expandIntervalWithinUnit(cL.top, cL.bottom, neededHUv);
              nextEffective[leftPage] = clampEffectiveBox(cL.left, nTop, cL.right, nBot);
            }
            if (hRPt < sharedHeightPt) {
              const neededHUv = Math.min(1, sharedHeightPt / rawHR);
              const [nTop, nBot] = expandIntervalWithinUnit(cR.top, cR.bottom, neededHUv);
              nextEffective[rightPage] = clampEffectiveBox(cR.left, nTop, cR.right, nBot);
            }
          }
        }
      }
    } else {
      this.pageParityEnvelopes.fill(FULL_CROP_BOX);
    }

    const changedPages: number[] = [];
    for (let page = 0; page < this.pageCount; page++) {
      const next = nextEffective[page];
      if (!cropBoxesEqual(this.effectiveCrops[page], next)) {
        this.effectiveCrops[page] = next;
        this.cropRevisions[page] = (this.cropRevisions[page] + 1) >>> 0;
        changedPages.push(page);
      }
      if (isFullCropBox(next)) {
        this.widths[page] = this.rawWidths[page];
        this.heights[page] = this.rawHeights[page];
      } else {
        this.widths[page] = (next.right - next.left) * this.rawWidths[page];
        this.heights[page] = (next.bottom - next.top) * this.rawHeights[page];
      }
    }

    // Eliminate sub-ULP Float32 rounding drift across harmonized facing pages so
    // `row.slotHeights[0] === row.slotHeights[1]` holds with exact IEEE-754 equality.
    if (this.autoCropEnabled) {
      for (const row of baseRows) {
        if (row.slots.length === 2 && row.slots[0] !== BLANK && row.slots[1] !== BLANK) {
          const leftPage = row.slots[0];
          const rightPage = row.slots[1];
          if (Math.abs(this.heights[leftPage] - this.heights[rightPage]) <= 1e-3) {
            const unifiedH = Math.max(this.heights[leftPage], this.heights[rightPage]);
            this.heights[leftPage] = unifiedH;
            this.heights[rightPage] = unifiedH;
          }
          if (Math.abs(this.widths[leftPage] - this.widths[rightPage]) <= 1e-3) {
            const unifiedW = Math.max(this.widths[leftPage], this.widths[rightPage]);
            this.widths[leftPage] = unifiedW;
            this.widths[rightPage] = unifiedW;
          }
        }
      }
    }

    this.currentRows = baseRows.map((row) => {
      const fallbackPartner = row.pages[0] ?? 0;
      const slotWidths = row.slots.map((slotPage) => {
        const p = slotPage === BLANK ? fallbackPartner : slotPage;
        return this.widths[p] ?? 0;
      });
      const slotHeights = row.slots.map((slotPage) => {
        const p = slotPage === BLANK ? fallbackPartner : slotPage;
        return this.heights[p] ?? 0;
      });
      return {
        slots: row.slots,
        pages: row.pages,
        slotWidths,
        slotHeights,
        widthPt: slotWidths.reduce((sum, w) => sum + w, 0),
        heightPt: slotHeights.length > 0 ? Math.max(...slotHeights) : 0,
      };
    });

    if (changedPages.length > 0) {
      this.layoutRevision = (this.layoutRevision + 1) >>> 0;
    }
    return changedPages;
  }
}
