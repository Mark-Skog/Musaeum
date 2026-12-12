import { describe, expect, it } from 'vitest';

import { GEOMETRY_MAGIC } from '../protocol';
import { FULL_CROP_BOX } from './crop';
import { PageCropLayout, parseGeometry } from './layout';
import { planSpreads } from './spreads';

function table(pages: Array<[number, number]>): ArrayBuffer {
  const bytes = new ArrayBuffer(8 + pages.length * 8);
  const view = new DataView(bytes);
  view.setUint32(0, GEOMETRY_MAGIC, true);
  view.setUint32(4, pages.length, true);
  pages.forEach(([width, height], index) => {
    view.setFloat32(8 + index * 8, width, true);
    view.setFloat32(12 + index * 8, height, true);
  });
  return bytes;
}

describe('parseGeometry', () => {
  it('reads the table the host produces', () => {
    expect(
      Array.from(
        parseGeometry(
          table([
            [612, 792],
            [842, 595],
          ]),
        ),
      ),
    ).toEqual([612, 792, 842, 595]);
  });

  it('rejects damaged tables', () => {
    expect(() => parseGeometry(new ArrayBuffer(4))).toThrow(/too short/);
    expect(() => parseGeometry(new ArrayBuffer(8))).toThrow(/magic/);
    expect(() => parseGeometry(table([[1, 1]]).slice(0, 12))).toThrow(/length/);
  });
});

describe('PageCropLayout book-wide uniform parity auto-crop model', () => {
  it('keeps FULL_CROP_BOX when autoCrop is OFF and applies uniform parity envelopes across the size class when ON', () => {
    const rawW = new Float32Array([600, 600, 600]);
    const rawH = new Float32Array([800, 800, 800]);
    const doublePlan = planSpreads('double', 'TwoPageRight', 'L2R');

    const layout = new PageCropLayout(rawW, rawH, {
      autoCrop: false,
      plan: doublePlan,
      crops: [
        { page: 1, left: 0.14, top: 0.12, right: 0.92, bottom: 0.88 },
        { page: 2, left: 0.06, top: 0.08, right: 0.84, bottom: 0.9 },
      ],
    });

    // When autoCrop is OFF: zero dimension change and FULL_CROP_BOX everywhere
    expect(Array.from(layout.widths)).toEqual([600, 600, 600]);
    expect(Array.from(layout.heights)).toEqual([800, 800, 800]);
    expect(layout.effectiveCrop(1)).toBe(FULL_CROP_BOX);
    expect(layout.croppedPageCount).toBe(0);

    // Enable autoCrop: all 3 pages in the 600x800 size class receive uniform dimensions (including cover page 0!)
    const changed = layout.setAutoCrop(true);
    expect(changed).toEqual([0, 1, 2]);
    expect(layout.croppedPageCount).toBe(3);
    expect(layout.heights[0]).toBe(layout.heights[1]);
    expect(layout.heights[1]).toBe(layout.heights[2]);
    expect(layout.widths[0]).toBe(layout.widths[1]);
    expect(layout.widths[1]).toBe(layout.widths[2]);
    expect(layout.rows[1].slotHeights[0]).toBe(layout.rows[1].slotHeights[1]);
    expect(layout.rows[1].slotWidths[0]).toBe(layout.rows[1].slotWidths[1]);

    // Switching to single-page plan pools the size class into a uniform single-page envelope without clipping ink
    layout.rebuildForPlan(planSpreads('single', null, 'L2R'));
    expect(layout.heights[0]).toBe(layout.heights[1]);
    expect(layout.heights[1]).toBe(layout.heights[2]);
    expect(layout.effectiveCrop(1).top).toBeLessThanOrEqual(0.12 + 1e-6);
    expect(layout.effectiveCrop(2).top).toBeLessThanOrEqual(0.08 + 1e-6);
    expect(layout.effectiveCrop(2).bottom).toBeGreaterThanOrEqual(0.9 - 1e-6);
  });

  it('gives a blank facing page mirrored horizontal bounds and identical effective height (slotHeights[0] === slotHeights[1])', () => {
    const rawW = new Float32Array([600, 600, 600, 600]);
    const rawH = new Float32Array([800, 800, 800, 800]);
    const doublePlan = planSpreads('double', 'TwoPageRight', 'L2R');

    // Page 1 (left/verso) is cropped; facing page 2 (right/recto) is completely blank (FULL_CROP_BOX)
    const layout = new PageCropLayout(rawW, rawH, {
      autoCrop: true,
      plan: doublePlan,
      crops: [
        { page: 1, left: 0.16, top: 0.1, right: 0.92, bottom: 0.88 },
        { page: 2, ...FULL_CROP_BOX },
      ],
    });

    const c1 = layout.effectiveCrop(1);
    const c2 = layout.effectiveCrop(2);
    expect(c1).toEqual({ left: 0.16, top: 0.1, right: 0.92, bottom: 0.88 });
    // Blank facing page 2 inherits mirrored bounds `[1 - 0.92, 1 - 0.16] = [0.08, 0.84]` and identical top/bottom!
    expect(c2.left).toBeCloseTo(0.08, 6);
    expect(c2.right).toBeCloseTo(0.84, 6);
    expect(c2.top).toBeCloseTo(0.1, 6);
    expect(c2.bottom).toBeCloseTo(0.88, 6);

    const spreadRow = layout.rows[1];
    expect(spreadRow.slots).toEqual([1, 2]);
    expect(spreadRow.slotHeights[0]).toBe(spreadRow.slotHeights[1]);
    expect(spreadRow.slotWidths[0]).toBe(spreadRow.slotWidths[1]);
  });

  it('produces a uniform book-wide parity envelope across a multi-page book with one edge-artifact outlier, short chapter endings, and shifted scans without clipping headers', () => {
    const pageCount = 20;
    const rawW = new Float32Array(pageCount).fill(600);
    const rawH = new Float32Array(pageCount).fill(800);
    const doublePlan = planSpreads('double', 'TwoPageRight', 'L2R');

    const crops = [];
    for (let page = 0; page < pageCount; page++) {
      if (page === 0) {
        // Half-title cover with small centered title block
        crops.push({ page, left: 0.28, top: 0.35, right: 0.72, bottom: 0.52 });
        continue;
      }
      if (page === 6) {
        // Blank divider page -> FULL_CROP_BOX
        crops.push({ page, ...FULL_CROP_BOX });
        continue;
      }
      if (page === 7) {
        // Scanner edge-smudge outlier across page perimeter (> 92% on both axes -> sanitized to FULL_CROP_BOX)
        crops.push({ page, left: 0.004, top: 0.005, right: 0.995, bottom: 0.996 });
        continue;
      }
      if (page === 11) {
        // Single-edge border streak outlier on left margin only (`left = 0.005`, width `0.905 <= 0.92`)
        crops.push({ page, left: 0.005, top: 0.09, right: 0.91, bottom: 0.9 });
        continue;
      }
      if (page === 13) {
        // Chapter-ending verso page with only 5 lines at top
        crops.push({ page, left: 0.15, top: 0.11, right: 0.74, bottom: 0.27 });
        continue;
      }
      if (page === 14) {
        // Slightly off-center recto scan shifted +0.03 right (same 0.76 ink width)
        crops.push({ page, left: 0.12, top: 0.09, right: 0.88, bottom: 0.9 });
        continue;
      }
      // Normal verso (`page % 2 === 1`) and recto (`page % 2 === 0`) body pages; half have running headers at top = 0.08
      const hasHeader = page % 4 === 1 || page % 4 === 2;
      const top = hasHeader ? 0.08 : 0.11;
      if (page % 2 === 1) {
        crops.push({ page, left: 0.15, top, right: 0.91, bottom: 0.9 });
      } else {
        crops.push({ page, left: 0.09, top, right: 0.85, bottom: 0.9 });
      }
    }

    const layout = new PageCropLayout(rawW, rawH, {
      autoCrop: true,
      plan: doublePlan,
      crops,
    });

    const expectedWidthPt = 0.76 * 600; // 456 pt
    const expectedHeightPt = (0.9 - 0.08) * 800; // 656 pt (preserves top=0.08 headers and bottom=0.90 footers!)

    // Book-wide parity envelope rejected page 11's `left = 0.005` edge streak and preserved `top = 0.08` headers!
    expect(layout.parityEnvelope(1)).toEqual({ left: 0.15, top: 0.08, right: 0.91, bottom: 0.9 });
    expect(layout.parityEnvelope(2)).toEqual({ left: 0.09, top: 0.08, right: 0.85, bottom: 0.9 });

    // Every single 2-page spread in the entire book has strictly matching facing slot heights (`slotHeights[0] === slotHeights[1]`)!
    for (const row of layout.rows) {
      if (row.slots.length === 2) {
        expect(row.slotHeights[0]).toBe(row.slotHeights[1]);
      }
    }

    // All normal body pages, half-title (0), blank page (6), perimeter-smudge page (7), chapter-end page (13),
    // and shifted-scan page (14) share the exact same uniform width (456 pt) and height (656 pt)!
    for (let page = 0; page < pageCount; page++) {
      expect(layout.heights[page]).toBeCloseTo(expectedHeightPt, 4);
      if (page !== 11) {
        expect(layout.widths[page]).toBeCloseTo(expectedWidthPt, 4);
      }
    }

    // Off-center page 14 slid its 0.76 window right to [0.12, 0.88] so its right=0.88 ink is unclipped while keeping exact width 456 pt
    expect(layout.effectiveCrop(14).left).toBeCloseTo(0.12, 6);
    expect(layout.effectiveCrop(14).right).toBeCloseTo(0.88, 6);

    // Normal headers at top=0.08 and footers at bottom=0.90 are never clipped on any page
    for (const page of [1, 2, 5, 9, 10, 13, 14, 17, 18]) {
      const eff = layout.effectiveCrop(page);
      const raw = layout.rawCrop(page);
      expect(eff.left).toBeLessThanOrEqual(raw.left + 1e-6);
      expect(eff.right).toBeGreaterThanOrEqual(raw.right - 1e-6);
      expect(eff.top).toBeLessThanOrEqual(raw.top + 1e-6);
      expect(eff.bottom).toBeGreaterThanOrEqual(raw.bottom - 1e-6);
    }
  });

  it('buckets ±3% raw size jitter together, isolates landscape plates, harmonizes full-bleed spreads, and ignores < 0.5% progressive jitter after 12 samples', () => {
    // 16 portrait pages with ±1% scan dimension jitter + 1 genuine landscape fold-out plate at page 8
    const rawW = new Float32Array(17);
    const rawH = new Float32Array(17);
    for (let i = 0; i < 17; i++) {
      if (i === 8) {
        rawW[i] = 1100;
        rawH[i] = 780;
      } else {
        rawW[i] = i % 2 === 0 ? 600 : 606; // 1% difference <= 3%
        rawH[i] = i % 2 === 0 ? 800 : 808; // 1% difference <= 3%
      }
    }

    const doublePlan = planSpreads('double', 'TwoPageRight', 'L2R');
    const initialCrops = [];
    for (let i = 0; i < 12; i++) {
      if (i === 8) continue;
      initialCrops.push({
        page: i,
        left: 0.12,
        top: 0.1,
        right: 0.88,
        bottom: 0.9,
      });
    }
    // Add one more portrait sample (page 12) so portrait class has 12 non-full samples (>= 12 stabilized!)
    initialCrops.push({ page: 12, left: 0.12, top: 0.1, right: 0.88, bottom: 0.9 });

    const layout = new PageCropLayout(rawW, rawH, {
      autoCrop: true,
      plan: doublePlan,
      crops: initialCrops,
    });

    expect(layout.sizeClassCount).toBe(2);
    expect(layout.sizeClassOf(0)).toBe(layout.sizeClassOf(1));
    expect(layout.sizeClassOf(8)).not.toBe(layout.sizeClassOf(0));

    // Even with 1% raw scan height difference (800 vs 808), facing spread heights match identically!
    for (const row of layout.rows) {
      if (row.slots.length === 2) {
        expect(row.slotHeights[0]).toBe(row.slotHeights[1]);
      }
    }

    // Progressive stability: subsequent batch with tiny 0.2% (< 0.5%) jitter does not move stabilized pages 0..12
    const revBeforeJitter = layout.revision;
    const jitterChanged = layout.updateCrops([
      { page: 13, left: 0.118, top: 0.098, right: 0.882, bottom: 0.902 },
      { page: 14, left: 0.118, top: 0.098, right: 0.882, bottom: 0.902 },
    ]);
    // Pages 13 & 14 already inherited the stabilized envelope and their raw ink fits inside or within <0.5% jitter;
    // pages 0..12 above the user's scroll viewport do not shift!
    for (let p = 0; p <= 12; p++) {
      expect(jitterChanged).not.toContain(p);
    }
    expect(layout.revision - revBeforeJitter).toBeLessThanOrEqual(1);

    // Genuine oversized vertical full-bleed plate on page 15 (`top: 0.02..0.97`) expands page 15 AND harmonizes
    // facing partner page 16 to the exact same effective height!
    layout.updateCrops([{ page: 15, left: 0.04, top: 0.02, right: 0.96, bottom: 0.97 }]);
    const fullBleedSpread = layout.rows.find(
      (r) => r.pages.includes(15) && r.pages.includes(16),
    )!;
    expect(fullBleedSpread).toBeDefined();
    expect(fullBleedSpread.slotHeights[0]).toBe(fullBleedSpread.slotHeights[1]);
    expect(layout.heights[15]).toBe(layout.heights[16]);
  });
});
