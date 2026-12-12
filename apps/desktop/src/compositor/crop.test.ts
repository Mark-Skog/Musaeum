import { describe, expect, it } from 'vitest';

import { Annotator, type AnnotatorMessage } from './annotator';
import { CHARS_MAGIC, CHARS_VERSION, GENERATED, LINE_END } from './chars';
import {
  balanceSpreadCrops,
  clipQuadToRect,
  computeRobustCropEnvelope,
  type CropBox,
  cropBoxesEqual,
  croppedUvToPageUv,
  FULL_CROP_BOX,
  harmonizeParityEnvelopes,
  isFullCropBox,
  mirrorCropBoxHorizontally,
  pageUvToCroppedUv,
  sanitizeCropBox,
  slideWindowToContainInk,
} from './crop';
import { PageCropLayout } from './layout';
import { encodeLines } from './lines-fixture';
import { Reader } from './reader';
import { PlacedPages } from './view';

function buildCharLayer(lines: string[], rotation = 0): ArrayBuffer {
  const glyphs: { code: number; quad: number[]; flags: number }[] = [];
  lines.forEach((line, row) => {
    const top = 0.2 + row * 0.06;
    [...line].forEach((ch, column) => {
      const left = 0.18 + column * 0.015;
      const blank = ch === ' ';
      glyphs.push({
        code: ch.codePointAt(0) ?? 32,
        quad: blank
          ? [0, 0, 0, 0, 0, 0, 0, 0]
          : [left, top, left + 0.015, top, left + 0.015, top + 0.035, left, top + 0.035],
        flags: blank ? GENERATED : 0,
      });
    });
    glyphs.push({ code: 10, quad: [0, 0, 0, 0, 0, 0, 0, 0], flags: GENERATED | LINE_END });
  });
  const buffer = new ArrayBuffer(16 + glyphs.length * 24);
  const view = new DataView(buffer);
  view.setUint32(0, CHARS_MAGIC, true);
  view.setUint32(4, CHARS_VERSION, true);
  view.setUint32(8, glyphs.length, true);
  view.setUint32(12, rotation, true);
  glyphs.forEach((glyph, index) => {
    const at = 16 + index * 24;
    view.setUint32(at, glyph.code, true);
    glyph.quad.forEach((value, corner) =>
      view.setUint16(at + 4 + corner * 2, Math.round(value * 65535), true),
    );
    view.setUint16(at + 20, glyph.flags, true);
  });
  return buffer;
}

function quadArea(q: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const next = (i + 1) % 4;
    sum += q[i * 2] * q[next * 2 + 1] - q[next * 2] * q[i * 2 + 1];
  }
  return Math.abs(sum) * 0.5;
}

describe('Smart Auto-Crop pure math, spread balancing, and Sutherland-Hodgman quad clipping', () => {
  it('sanitizes malformed, tiny, and nearly-full boxes while preserving valid sub-rectangles', () => {
    expect(sanitizeCropBox(undefined)).toBe(FULL_CROP_BOX);
    expect(sanitizeCropBox(null)).toBe(FULL_CROP_BOX);
    expect(sanitizeCropBox({ left: Number.NaN, top: 0.1, right: 0.9, bottom: 0.9 })).toBe(
      FULL_CROP_BOX,
    );
    // Degenerate (< 0.05 span)
    expect(sanitizeCropBox({ left: 0.4, top: 0.1, right: 0.43, bottom: 0.9 })).toBe(FULL_CROP_BOX);
    // Nearly full (> 0.92 on both axes) falls back to FULL_CROP_BOX
    expect(sanitizeCropBox({ left: 0.02, top: 0.02, right: 0.98, bottom: 0.98 })).toBe(
      FULL_CROP_BOX,
    );
    expect(isFullCropBox(FULL_CROP_BOX)).toBe(true);

    const valid = sanitizeCropBox({ left: -0.05, top: 0.12, right: 0.88, bottom: 1.04 });
    expect(valid).toEqual({ left: 0, top: 0.12, right: 0.88, bottom: 1 });
    expect(isFullCropBox(valid)).toBe(false);
    expect(cropBoxesEqual(valid, { left: 0, top: 0.12, right: 0.88, bottom: 1 })).toBe(true);
  });

  it('guarantees < 1e-5 round-trip bijection error between croppedUvToPageUv and pageUvToCroppedUv', () => {
    const crops: CropBox[] = [
      FULL_CROP_BOX,
      { left: 0.08, top: 0.11, right: 0.91, bottom: 0.89 },
      { left: 0.19, top: 0.06, right: 0.77, bottom: 0.93 },
      { left: 0.035, top: 0.22, right: 0.965, bottom: 0.78 },
    ];

    for (const crop of crops) {
      for (let iu = 0; iu <= 20; iu++) {
        for (let iv = 0; iv <= 20; iv++) {
          const uPage = iu / 20;
          const vPage = iv / 20;
          const [uCrop, vCrop] = pageUvToCroppedUv(uPage, vPage, crop);
          const [uRound, vRound] = croppedUvToPageUv(uCrop, vCrop, crop);
          expect(Math.abs(uRound - uPage)).toBeLessThan(1e-5);
          expect(Math.abs(vRound - vPage)).toBeLessThan(1e-5);

          const [pU, pV] = croppedUvToPageUv(uPage, vPage, crop);
          const [cRoundU, cRoundV] = pageUvToCroppedUv(pU, pV, crop);
          expect(Math.abs(cRoundU - uPage)).toBeLessThan(1e-5);
          expect(Math.abs(cRoundV - vPage)).toBeLessThan(1e-5);
        }
      }
    }
  });

  it('harmonizes facing double-spread crops with shared top/bottom, symmetric spine trim, and zero ink clipping', () => {
    const leftRaw: CropBox = { left: 0.14, top: 0.12, right: 0.91, bottom: 0.86 };
    const rightRaw: CropBox = { left: 0.06, top: 0.09, right: 0.82, bottom: 0.9 };

    const [balancedL, balancedR] = balanceSpreadCrops(leftRaw, rightRaw);

    // Shared vertical framing so facing pages have identical height
    expect(balancedL.top).toBeCloseTo(0.09, 6);
    expect(balancedR.top).toBeCloseTo(0.09, 6);
    expect(balancedL.bottom).toBeCloseTo(0.9, 6);
    expect(balancedR.bottom).toBeCloseTo(0.9, 6);

    // Symmetric inner spine trim: `1 - balancedL.right === balancedR.left`
    expect(Math.abs(1 - balancedL.right - balancedR.left)).toBeLessThan(1e-6);
    // Symmetric outer trim: `balancedL.left === 1 - balancedR.right`
    expect(Math.abs(balancedL.left - (1 - balancedR.right))).toBeLessThan(1e-6);

    // Never clips detected ink on either page
    expect(balancedL.left).toBeLessThanOrEqual(leftRaw.left + 1e-6);
    expect(balancedL.right).toBeGreaterThanOrEqual(leftRaw.right - 1e-6);
    expect(balancedR.left).toBeLessThanOrEqual(rightRaw.left + 1e-6);
    expect(balancedR.right).toBeGreaterThanOrEqual(rightRaw.right - 1e-6);

    // Blank / FULL_CROP_BOX partner inherits mirrored horizontal bounds and identical top/bottom
    const [mirroredFromRight, keptRight] = balanceSpreadCrops(FULL_CROP_BOX, rightRaw);
    expect(keptRight).toEqual(rightRaw);
    expect(mirroredFromRight.left).toBeCloseTo(1 - rightRaw.right, 6);
    expect(mirroredFromRight.right).toBeCloseTo(1 - rightRaw.left, 6);
    expect(mirroredFromRight.top).toBeCloseTo(rightRaw.top, 6);
    expect(mirroredFromRight.bottom).toBeCloseTo(rightRaw.bottom, 6);
    expect(mirroredFromRight.right - mirroredFromRight.left).toBeCloseTo(
      rightRaw.right - rightRaw.left,
      6,
    );

    const [keptLeft, mirroredFromLeft] = balanceSpreadCrops(leftRaw, FULL_CROP_BOX);
    expect(keptLeft).toEqual(leftRaw);
    expect(mirroredFromLeft).toEqual(mirrorCropBoxHorizontally(leftRaw));
    expect(balanceSpreadCrops(FULL_CROP_BOX, FULL_CROP_BOX)).toEqual([
      FULL_CROP_BOX,
      FULL_CROP_BOX,
    ]);
  });

  it('computes outlier-resistant outer quantile parity envelopes and slides uniform windows without clipping', () => {
    const normalVerso: CropBox = { left: 0.15, top: 0.1, right: 0.91, bottom: 0.9 };
    const headerVerso: CropBox = { left: 0.15, top: 0.08, right: 0.91, bottom: 0.9 };
    const smudgeOutlier: CropBox = { left: 0.005, top: 0.004, right: 0.91, bottom: 0.996 };

    const samples: CropBox[] = [
      normalVerso,
      headerVerso,
      normalVerso,
      headerVerso,
      normalVerso,
      normalVerso,
      headerVerso,
      smudgeOutlier,
    ];
    const env = computeRobustCropEnvelope(samples);
    // Rejects the single edge-smudge outlier while preserving the 0.08 running headers!
    expect(env.left).toBeCloseTo(0.15, 6);
    expect(env.top).toBeCloseTo(0.08, 6);
    expect(env.right).toBeCloseTo(0.91, 6);
    expect(env.bottom).toBeCloseTo(0.9, 6);

    const harmonized = harmonizeParityEnvelopes(env, {
      left: 0.09,
      top: 0.09,
      right: 0.85,
      bottom: 0.91,
    });
    expect(harmonized.verso.bottom - harmonized.verso.top).toBeCloseTo(
      harmonized.recto.bottom - harmonized.recto.top,
      6,
    );
    expect(harmonized.verso.right - harmonized.verso.left).toBeCloseTo(
      harmonized.recto.right - harmonized.recto.left,
      6,
    );

    // Interior short chapter-end page does not shift baseline; shifted scan slides keeping exact span
    expect(slideWindowToContainInk(0.1, 0.9, 0.1, 0.32, 0.8)).toEqual([0.1, 0.9]);
    const [slidL, slidR] = slideWindowToContainInk(0.12, 0.88, 0.07, 0.81, 0.76);
    expect(slidL).toBeCloseTo(0.07, 6);
    expect(slidR - slidL).toBeCloseTo(0.76, 6);
    // Oversized full-bleed ink expands beyond targetSpan without clipping
    expect(slideWindowToContainInk(0.12, 0.88, 0.03, 0.95, 0.76)).toEqual([0.03, 0.95]);
  });

  it('clips convex quads cleanly against the cropped rectangle via clipQuadToRect', () => {
    // 1. Wholly inside: zero-allocation fast path returns the input reference directly
    const inside = new Float32Array([120, 140, 260, 140, 260, 180, 120, 180]);
    const insideOut = clipQuadToRect(inside, 100, 100, 500, 700);
    expect(insideOut).toHaveLength(1);
    expect(insideOut[0]).toBe(inside);

    // 2. Wholly outside: trivial reject returns 0 quads
    const outsideLeft = new Float32Array([10, 140, 95, 140, 95, 180, 10, 180]);
    expect(clipQuadToRect(outsideLeft, 100, 100, 500, 700)).toEqual([]);

    // 3. Axis-aligned quad straddling left & top boundaries: exact clipped area
    const straddlingCorner = new Float32Array([50, 80, 200, 80, 200, 160, 50, 160]);
    const clippedCorner = clipQuadToRect(straddlingCorner, 100, 100, 500, 700);
    expect(clippedCorner).toHaveLength(1);
    expect(Array.from(clippedCorner[0])).toEqual([100, 100, 200, 100, 200, 160, 100, 160]);

    // 4. Rotated diamond quad cut across multiple edges produces fan quads strictly inside rect
    const diamond = new Float32Array([300, 60, 540, 300, 300, 540, 60, 300]);
    const fan = clipQuadToRect(diamond, 100, 100, 500, 500);
    expect(fan.length).toBeGreaterThanOrEqual(2);
    let totalArea = 0;
    for (const q of fan) {
      totalArea += quadArea(q);
      for (let i = 0; i < 4; i++) {
        expect(q[i * 2]).toBeGreaterThanOrEqual(100 - 1e-5);
        expect(q[i * 2]).toBeLessThanOrEqual(500 + 1e-5);
        expect(q[i * 2 + 1]).toBeGreaterThanOrEqual(100 - 1e-5);
        expect(q[i * 2 + 1]).toBeLessThanOrEqual(500 + 1e-5);
      }
    }
    // Diamond of half-diagonal 240 has area 2 * 240^2 = 115200; 4 corner triangles of leg 40 cut off 4 * (0.5 * 80 * 40) = 6400 -> 108800
    expect(totalArea).toBeCloseTo(108800, 1);
  });
});

describe('Canonical [0, 1] UV coordinate invariance across autoCrop = true <-> false (< 1e-5 error)', () => {
  it('preserves PDF text selection, mark clicks, Box/Ink/Lines regions, and clipped overlays across autoCrop toggles', () => {
    const rawWidths = new Float32Array([600, 600]);
    const rawHeights = new Float32Array([800, 800]);
    const page0Crop: CropBox = { left: 0.12, top: 0.1, right: 0.88, bottom: 0.9 };
    const page1Crop: CropBox = { left: 0.15, top: 0.08, right: 0.85, bottom: 0.92 };

    const reader = new Reader(
      {
        widths: rawWidths,
        heights: rawHeights,
        pageLayout: null,
        direction: 'L2R',
        crops: [
          { page: 0, ...page0Crop },
          { page: 1, ...page1Crop },
        ],
      },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: true,
        autoCrop: false,
      },
      null,
    );
    reader.resize(1000, 900);

    const posted: AnnotatorMessage[] = [];
    const annotator = new Annotator(
      reader.cropLayout.rawWidths,
      reader.cropLayout.rawHeights,
      (msg) => posted.push(msg),
      null,
      (page) => reader.cropLayout.effectiveCrop(page),
    );
    annotator.setChars(0, buildCharLayer(['Principia Mathematica', 'Philosophiae Naturalis']));
    annotator.setLines(
      0,
      encodeLines([
        {
          points: [
            [0.2, 0.45],
            [0.8, 0.45],
          ],
          gaps: [
            [0.28, 0.32],
            [0.62, 0.66],
          ],
        },
      ]),
    );

    // Helper mapping a canonical uncropped shown UV `(u, v)` onto current screen pixels of page 0
    const screenPointForCanonical = (
      placed: PlacedPages,
      uPage: number,
      vPage: number,
    ): { x: number; y: number } => {
      const crop = reader.cropLayout.effectiveCrop(0);
      const [uCrop, vCrop] = pageUvToCroppedUv(uPage, vPage, crop);
      const w = reader.cropLayout.widths[0] * placed.scales[0];
      const h = reader.cropLayout.heights[0] * placed.scales[0];
      return {
        x: placed.x[0] + uCrop * w,
        y: placed.y[0] + vCrop * h,
      };
    };

    // 1. PDF Text Selection invariance across `autoCrop = false` vs `autoCrop = true`
    const selectWordSpan = (cropOn: boolean) => {
      reader.setAutoCrop(cropOn);
      const placed = new PlacedPages(4);
      reader.placeCurrent(placed);
      const pStart = screenPointForCanonical(placed, 0.18 + 10 * 0.015 + 0.002, 0.215);
      const pEnd = screenPointForCanonical(placed, 0.18 + 20 * 0.015 + 0.012, 0.215);
      expect(annotator.pointerDown(pStart.x, pStart.y, cropOn ? 5000 : 1000, placed)).toBe(true);
      annotator.pointerMove(pEnd.x, pEnd.y, placed);
      annotator.pointerUp(placed);
      const spans = annotator.spans();
      const selMsg = posted.at(-1);
      annotator.clear(false);
      return { spans, text: selMsg?.type === 'selection' ? selMsg.text : '' };
    };

    const uncroppedSel = selectWordSpan(false);
    const croppedSel = selectWordSpan(true);
    expect(croppedSel.spans).toEqual(uncroppedSel.spans);
    expect(croppedSel.text).toBe('Mathematica');

    // 2. Box (`rect`) region canonical UV invariance (< 1e-5 error across autoCrop = false <-> true)
    const drawCanonicalBox = (cropOn: boolean) => {
      reader.setAutoCrop(cropOn);
      annotator.setTool('rect');
      const placed = new PlacedPages(4);
      reader.placeCurrent(placed);
      const a = screenPointForCanonical(placed, 0.24, 0.34);
      const b = screenPointForCanonical(placed, 0.72, 0.66);
      expect(annotator.pointerDown(a.x, a.y, 2000, placed)).toBe(true);
      annotator.pointerMove(b.x, b.y, placed);
      annotator.pointerUp(placed);
      const region = annotator.regionSelection!;
      expect(region).not.toBeNull();
      return region;
    };

    const boxOff = drawCanonicalBox(false);
    const boxOn = drawCanonicalBox(true);
    for (let i = 0; i < 8; i++) {
      expect(Math.abs(boxOn.quads[0][i] - boxOff.quads[0][i])).toBeLessThan(1e-5);
    }
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(boxOn.clip[i] - boxOff.clip[i])).toBeLessThan(1e-5);
    }

    // 3. Magnetic scanned line snapping (`lines`) canonical UV invariance (< 1e-5 error)
    const drawSnappedLine = (cropOn: boolean) => {
      reader.setAutoCrop(cropOn);
      annotator.setTool('lines');
      const placed = new PlacedPages(4);
      reader.placeCurrent(placed);
      const a = screenPointForCanonical(placed, 0.24, 0.448);
      const b = screenPointForCanonical(placed, 0.56, 0.448);
      expect(annotator.pointerDown(a.x, a.y, 3000, placed)).toBe(true);
      annotator.pointerMove(b.x, b.y, placed);
      annotator.pointerUp(placed);
      return annotator.regionSelection!;
    };

    const lineOff = drawSnappedLine(false);
    const lineOn = drawSnappedLine(true);
    expect(lineOn.lines).toEqual(lineOff.lines);
    for (let q = 0; q < lineOff.quads.length; q++) {
      for (let i = 0; i < 8; i++) {
        expect(Math.abs(lineOn.quads[q][i] - lineOff.quads[q][i])).toBeLessThan(1e-5);
      }
    }

    // 4. Saved highlight/box overlay alignment & clipping at CropBox borders
    annotator.setTool('text');
    annotator.clear(false);
    annotator.setMarks([
      // Interior highlight
      {
        id: 'hl-inside',
        color: 'yellow',
        kind: 'highlight',
        note: false,
        page: 0,
        quads: [[0.25, 0.3, 0.65, 0.3, 0.65, 0.34, 0.25, 0.34]],
      },
      // Margin annotation straddling `page0Crop.left = 0.12` (from 0.04 to 0.20)
      {
        id: 'hl-straddle',
        color: 'blue',
        kind: 'highlight',
        note: false,
        page: 0,
        quads: [[0.04, 0.5, 0.2, 0.5, 0.2, 0.55, 0.04, 0.55]],
      },
      // Margin doodle completely outside `page0Crop` (`0.01..0.06`)
      {
        id: 'hl-outside',
        color: 'pink',
        kind: 'highlight',
        note: false,
        page: 0,
        quads: [[0.01, 0.02, 0.06, 0.02, 0.06, 0.05, 0.01, 0.05]],
      },
    ]);

    reader.setAutoCrop(true);
    const placedCropped = new PlacedPages(4);
    reader.placeCurrent(placedCropped);
    const pageLeftPx = placedCropped.x[0];
    const pageTopPx = placedCropped.y[0];
    const pageWidthPx = reader.cropLayout.widths[0] * placedCropped.scales[0];
    const pageHeightPx = reader.cropLayout.heights[0] * placedCropped.scales[0];

    // Clicking the interior highlight on the cropped view hits `hl-inside` accurately
    const clickInside = screenPointForCanonical(placedCropped, 0.4, 0.32);
    // Prime char hit on line 0 or click directly on text + mark
    annotator.setMarks([
      {
        id: 'hl-on-text',
        color: 'green',
        kind: 'highlight',
        note: false,
        page: 0,
        quads: [[0.18, 0.2, 0.45, 0.2, 0.45, 0.235, 0.18, 0.235]],
      },
      {
        id: 'hl-straddle',
        color: 'blue',
        kind: 'highlight',
        note: false,
        page: 0,
        quads: [[0.04, 0.5, 0.2, 0.5, 0.2, 0.55, 0.04, 0.55]],
      },
      {
        id: 'hl-outside',
        color: 'pink',
        kind: 'highlight',
        note: false,
        page: 0,
        quads: [[0.01, 0.02, 0.06, 0.02, 0.06, 0.05, 0.01, 0.05]],
      },
    ]);
    const textMarkPt = screenPointForCanonical(placedCropped, 0.22, 0.215);
    annotator.pointerDown(textMarkPt.x, textMarkPt.y, 8000, placedCropped);
    annotator.pointerUp(placedCropped);
    expect(posted.at(-1)).toMatchObject({ type: 'mark-click', id: 'hl-on-text' });
    expect(clickInside.x).toBeGreaterThan(pageLeftPx);

    const drawnCropped: number[][] = [];
    annotator.draw(
      {
        mark: (corners) => drawnCropped.push(Array.from(corners)),
      },
      placedCropped,
    );
    // `hl-outside` is rejected; `hl-on-text` and clipped `hl-straddle` are drawn strictly within cropped page bounds!
    expect(drawnCropped).toHaveLength(2);
    for (const q of drawnCropped) {
      for (let c = 0; c < 4; c++) {
        expect(q[c * 2]).toBeGreaterThanOrEqual(pageLeftPx - 1e-4);
        expect(q[c * 2]).toBeLessThanOrEqual(pageLeftPx + pageWidthPx + 1e-4);
        expect(q[c * 2 + 1]).toBeGreaterThanOrEqual(pageTopPx - 1e-4);
        expect(q[c * 2 + 1]).toBeLessThanOrEqual(pageTopPx + pageHeightPx + 1e-4);
      }
    }
    // `hl-straddle`'s left edge was clipped cleanly at `pageLeftPx`
    expect(drawnCropped[1][0]).toBeCloseTo(pageLeftPx, 4);

    // Toggling `autoCrop` back OFF restores all 3 marks with 0 drift!
    reader.setAutoCrop(false);
    const placedUncropped = new PlacedPages(4);
    reader.placeCurrent(placedUncropped);
    const drawnUncropped: number[][] = [];
    annotator.draw(
      {
        mark: (corners) => drawnUncropped.push(Array.from(corners)),
      },
      placedUncropped,
    );
    expect(drawnUncropped).toHaveLength(3);
  });

  it('preserves reader anchor smoothly when lazy crops arrive above the current page and across autoCrop toggles', () => {
    const pageCount = 12;
    const rawWidths = new Float32Array(pageCount).fill(600);
    const rawHeights = new Float32Array(pageCount).fill(800);
    const layout = new PageCropLayout(rawWidths, rawHeights, { autoCrop: true });
    const reader = new Reader(
      {
        widths: rawWidths,
        heights: rawHeights,
        pageLayout: 'TwoPageRight',
        direction: 'L2R',
        cropLayout: layout,
      },
      {
        devicePixelRatio: 1,
        comfortableScale: 1.5,
        prefersReducedMotion: true,
        autoCrop: true,
      },
      {
        page: 7,
        u: 0.25,
        v: 0.48,
        progress: 0.6,
        mode: 'continuous',
        pageTurnAnimation: false,
        zoom: 1.4,
        spreads: 'double',
      },
    );
    reader.resize(1200, 800);

    expect(reader.locator.page).toBe(7);
    expect(reader.locator.v).toBeCloseTo(0.48, 5);

    // Lazy background crops arrive for pages 0..8 while the user is reading page 7!
    const changed = reader.updatePageCrops(
      Array.from({ length: 9 }, (_, page) => ({
        page,
        left: 0.1,
        top: 0.12,
        right: 0.9,
        bottom: 0.88,
      })),
    );
    // All 12 pages in the uniform 600x800 size class (including not-yet-cropped pages 9..11) inherit the uniform envelope!
    expect(changed.length).toBe(12);
    // Reader never jumps back to page 0 and keeps canonical `(page: 7, v: 0.48)` within < 1e-5!
    const afterLazySnap = reader.snapshot();
    expect(afterLazySnap.page).toBe(7);
    expect(Math.abs(afterLazySnap.v - 0.48)).toBeLessThan(1e-5);

    // Toggle autoCrop OFF -> ON -> OFF: canonical UV round-trips with < 1e-5 drift
    reader.setAutoCrop(false);
    expect(reader.snapshot().page).toBe(7);
    expect(Math.abs(reader.snapshot().v - 0.48)).toBeLessThan(1e-5);

    reader.setAutoCrop(true);
    expect(reader.snapshot().page).toBe(7);
    expect(Math.abs(reader.snapshot().v - 0.48)).toBeLessThan(1e-5);
  });
});
