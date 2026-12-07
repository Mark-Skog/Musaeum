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
    expect(Array.from(parseGeometry(table([[612, 792], [842, 595]])))).toEqual([612, 792, 842, 595]);
  });

  it('rejects damaged tables', () => {
    expect(() => parseGeometry(new ArrayBuffer(4))).toThrow(/too short/);
    expect(() => parseGeometry(new ArrayBuffer(8))).toThrow(/magic/);
    expect(() => parseGeometry(table([[1, 1]]).slice(0, 12))).toThrow(/length/);
  });
});

describe('PageCropLayout', () => {
  it('keeps FULL_CROP_BOX when autoCrop is OFF and balances facing double spreads when autoCrop is ON', () => {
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

    // Enable autoCrop: pages 1 and 2 face each other on row 1 and are harmonized via balanceSpreadCrops
    const changed = layout.setAutoCrop(true);
    expect(changed).toEqual([1, 2]);
    expect(layout.croppedPageCount).toBe(2);
    expect(layout.heights[1]).toBeCloseTo(layout.heights[2], 5);
    const c1 = layout.effectiveCrop(1);
    const c2 = layout.effectiveCrop(2);
    expect(Math.abs(1 - c1.right - c2.left)).toBeLessThan(1e-6);

    // Switching to single-page plan gives each page its own individual sanitized raw crop
    layout.rebuildForPlan(planSpreads('single', null, 'L2R'));
    expect(layout.effectiveCrop(1).top).toBeCloseTo(0.12, 5);
    expect(layout.effectiveCrop(2).top).toBeCloseTo(0.08, 5);
  });
});
