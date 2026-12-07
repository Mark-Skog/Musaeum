/**
 * The host's page-size table and non-destructive Smart Auto-Crop logical layout derivation.
 *
 * Keeps immutable uncropped page dimensions (`rawWidths`, `rawHeights`) alongside effective logical
 * dimensions (`widths`, `heights`) derived from `(crop.right - crop.left) * rawWidthPt` by
 * `(crop.bottom - crop.top) * rawHeightPt` when `autoCrop` is ON (with `balanceSpreadCrops`
 * harmonizing facing pages in double-spread mode), or exact raw dimensions (`FULL_CROP_BOX`) when
 * `autoCrop` is OFF.
 */

import { GEOMETRY_MAGIC } from '../protocol';
import {
  balanceSpreadCrops,
  type CropBox,
  cropBoxesEqual,
  FULL_CROP_BOX,
  isFullCropBox,
  type PageCropEntry,
  sanitizeCropBox,
} from './crop';
import { BLANK, buildRows, planSpreads, type Row, type SpreadPlan } from './spreads';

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
  private readonly cropRevisions: Uint32Array;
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
    this.cropRevisions = new Uint32Array(this.pageCount);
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

  /** Effective `CropBox` for `page` (`FULL_CROP_BOX` when `autoCrop` is OFF, spread-balanced when ON). */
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
    return this.recompute();
  }

  /**
   * Stores sanitized per-page `CropBox` bounds; if `autoCrop` is ON, recomputes spread-balanced
   * effective dimensions and returns every page index whose effective `CropBox` changed.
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

  /** Rebuilds rows and effective spread-balanced crops for `plan`, returning rows and changed pages. */
  rebuildForPlan(plan: SpreadPlan): { rows: Row[]; changedPages: number[] } {
    this.currentPlan = plan;
    const changedPages = this.recompute();
    return { rows: this.currentRows, changedPages };
  }

  private recompute(): number[] {
    // Pairing and landscape classification always use raw uncropped geometry so portrait pages never
    // flip into solo landscape rows when top/bottom margins are trimmed more than left/right.
    const baseRows = buildRows(this.rawWidths, this.rawHeights, this.currentPlan);
    const nextEffective = new Array<CropBox>(this.pageCount).fill(FULL_CROP_BOX);

    if (this.autoCropEnabled) {
      for (const row of baseRows) {
        if (row.slots.length === 2 && row.slots[0] !== BLANK && row.slots[1] !== BLANK) {
          const leftPage = row.slots[0];
          const rightPage = row.slots[1];
          const [balancedLeft, balancedRight] = balanceSpreadCrops(
            this.rawCrops[leftPage],
            this.rawCrops[rightPage],
          );
          nextEffective[leftPage] = balancedLeft;
          nextEffective[rightPage] = balancedRight;
        } else {
          for (const page of row.pages) {
            nextEffective[page] = this.rawCrops[page];
          }
        }
      }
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
