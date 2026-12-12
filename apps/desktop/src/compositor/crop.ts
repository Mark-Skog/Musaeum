/**
 * Non-destructive Smart Auto-Crop types, spread-balancing helper, sub-rectangle quad clipping,
 * and exact bijection between canonical uncropped `[0, 1]` page UV coordinates and displayed
 * cropped `[0, 1]` UV coordinates (`< 1e-5` round-trip error).
 */

export interface CropBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface PageCropEntry extends CropBox {
  readonly page: number;
}

/** Canonical uncropped full-page bounds `[0, 0, 1, 1]`. */
export const FULL_CROP_BOX: CropBox = Object.freeze({
  left: 0,
  top: 0,
  right: 1,
  bottom: 1,
});

const MIN_VALID_SPAN = 0.05;
const NEARLY_FULL_THRESHOLD = 0.92;

/** Whether `box` equals `FULL_CROP_BOX` within floating-point tolerance. */
export function isFullCropBox(box: CropBox): boolean {
  return (
    Math.abs(box.left) <= 1e-5 &&
    Math.abs(box.top) <= 1e-5 &&
    Math.abs(box.right - 1) <= 1e-5 &&
    Math.abs(box.bottom - 1) <= 1e-5
  );
}

/** Whether two `CropBox` values match within floating-point tolerance. */
export function cropBoxesEqual(a: CropBox, b: CropBox): boolean {
  return (
    Math.abs(a.left - b.left) <= 1e-6 &&
    Math.abs(a.top - b.top) <= 1e-6 &&
    Math.abs(a.right - b.right) <= 1e-6 &&
    Math.abs(a.bottom - b.bottom) <= 1e-6
  );
}

/** Validates and clamps external crop bounds into `[0, 1]`, falling back to `FULL_CROP_BOX`. */
export function sanitizeCropBox(input?: Partial<CropBox> | null): CropBox {
  if (input === undefined || input === null) {
    return FULL_CROP_BOX;
  }
  const { left: rawL, top: rawT, right: rawR, bottom: rawB } = input;
  if (
    typeof rawL !== 'number' ||
    typeof rawT !== 'number' ||
    typeof rawR !== 'number' ||
    typeof rawB !== 'number' ||
    !Number.isFinite(rawL) ||
    !Number.isFinite(rawT) ||
    !Number.isFinite(rawR) ||
    !Number.isFinite(rawB)
  ) {
    return FULL_CROP_BOX;
  }
  const left = Math.min(1, Math.max(0, rawL));
  const top = Math.min(1, Math.max(0, rawT));
  const right = Math.min(1, Math.max(0, rawR));
  const bottom = Math.min(1, Math.max(0, rawB));
  if (right - left < MIN_VALID_SPAN || bottom - top < MIN_VALID_SPAN) {
    return FULL_CROP_BOX;
  }
  if (right - left > NEARLY_FULL_THRESHOLD && bottom - top > NEARLY_FULL_THRESHOLD) {
    return FULL_CROP_BOX;
  }
  if (
    left <= 1e-5 &&
    top <= 1e-5 &&
    Math.abs(right - 1) <= 1e-5 &&
    Math.abs(bottom - 1) <= 1e-5
  ) {
    return FULL_CROP_BOX;
  }
  return { left, top, right, bottom };
}

/**
 * Maps displayed cropped UV `(uCrop, vCrop)` back to canonical uncropped `[0, 1]` page UV.
 */
export function croppedUvToPageUv(
  uCrop: number,
  vCrop: number,
  crop: CropBox,
): [number, number] {
  const w = crop.right - crop.left;
  const h = crop.bottom - crop.top;
  if (!(w > 0) || !(h > 0)) {
    return [uCrop, vCrop];
  }
  return [crop.left + uCrop * w, crop.top + vCrop * h];
}

/**
 * Maps canonical uncropped `[0, 1]` page UV `(uPage, vPage)` into displayed cropped UV.
 */
export function pageUvToCroppedUv(
  uPage: number,
  vPage: number,
  crop: CropBox,
): [number, number] {
  const w = crop.right - crop.left;
  const h = crop.bottom - crop.top;
  if (!(w > 0) || !(h > 0)) {
    return [uPage, vPage];
  }
  return [(uPage - crop.left) / w, (vPage - crop.top) / h];
}

/**
 * Mirrors a `CropBox` horizontally across the spine (`left' = 1 - right`, `right' = 1 - left`)
 * while preserving `top`, `bottom`, and exact width/height spans.
 */
export function mirrorCropBoxHorizontally(box: CropBox): CropBox {
  if (isFullCropBox(box)) {
    return FULL_CROP_BOX;
  }
  const left = Math.min(1, Math.max(0, 1 - box.right));
  const right = Math.min(1, Math.max(0, 1 - box.left));
  const top = Math.min(1, Math.max(0, box.top));
  const bottom = Math.min(1, Math.max(0, box.bottom));
  if (right - left < MIN_VALID_SPAN || bottom - top < MIN_VALID_SPAN) {
    return FULL_CROP_BOX;
  }
  return { left, top, right, bottom };
}

/**
 * Expands `[minVal, maxVal]` symmetrically around its midpoint to `targetSpan`, clamped cleanly
 * within `[0, 1]` without ever shrinking below `[minVal, maxVal]`.
 */
export function expandIntervalWithinUnit(
  minVal: number,
  maxVal: number,
  targetSpan: number,
): [number, number] {
  const lo = Math.min(1, Math.max(0, minVal));
  const hi = Math.min(1, Math.max(lo, maxVal));
  if (targetSpan <= hi - lo + 1e-12) {
    return [lo, hi];
  }
  const span = Math.min(1, targetSpan);
  const mid = 0.5 * (lo + hi);
  let start = mid - 0.5 * span;
  let end = start + span;
  if (start < 0) {
    start = 0;
    end = span;
  }
  if (end > 1) {
    end = 1;
    start = Math.max(0, 1 - span);
  }
  return [start, end];
}

/**
 * Slides a uniform envelope window `[envMin, envMax]` (adjusted to `targetSpan`) within `[0, 1]`
 * to frame `[rawMin, rawMax]` while holding exact span `targetSpan` constant:
 * - If `[rawMin, rawMax]` already lies inside the envelope window (including short chapter-end or
 *   chapter-opening pages), keeps the envelope window fixed with zero baseline shift.
 * - If `[rawMin, rawMax]` is slightly shifted outside the window (off-center scan) while its span
 *   fits within `targetSpan`, slides the window minimally to contain it without changing span.
 * - Only if `rawMax - rawMin` strictly exceeds `targetSpan` (genuine full-bleed / oversized content),
 *   expands the returned interval to `[rawMin, rawMax]` so zero ink is clipped.
 */
export function slideWindowToContainInk(
  envMin: number,
  envMax: number,
  rawMin: number,
  rawMax: number,
  targetSpan: number,
): [number, number] {
  const lo = Math.min(1, Math.max(0, rawMin));
  const hi = Math.min(1, Math.max(lo, rawMax));
  const span = Math.min(1, Math.max(0, targetSpan));
  const rawSpan = hi - lo;
  if (rawSpan > span + 1e-6) {
    return [lo, hi];
  }
  const [winMin, winMax] =
    Math.abs(envMax - envMin - span) <= 1e-7
      ? [Math.min(1 - span, Math.max(0, envMin)), Math.min(1 - span, Math.max(0, envMin)) + span]
      : expandIntervalWithinUnit(envMin, envMax, span);

  if (lo >= winMin - 1e-7 && hi <= winMax + 1e-7) {
    return [winMin, winMax];
  }
  if (lo < winMin) {
    const start = Math.max(0, Math.min(1 - span, lo));
    return [start, start + span];
  }
  const end = Math.min(1, Math.max(span, hi));
  return [end - span, end];
}

/**
 * Computes a robust outer `CropBox` envelope across known non-full `samples`.
 * Uses outer `~5th` / `~95th` order-statistic quantiles once sufficient samples exist (`>= 6` by
 * default, or `>= 3` in a parity slot when `allowQuantileTrim === true` for a class with `>= 6`
 * total samples) so headers, footers, and page numbers are preserved while 1–2 rare edge-smudge
 * outlier pages cannot blow up the book's crop; uses exact `min`/`max` for smaller sample counts.
 */
export function computeRobustCropEnvelope(
  samples: readonly CropBox[],
  allowQuantileTrim?: boolean,
): CropBox {
  const valid: CropBox[] = [];
  for (const box of samples) {
    const s = sanitizeCropBox(box);
    if (!isFullCropBox(s)) {
      valid.push(s);
    }
  }
  const n = valid.length;
  if (n === 0) {
    return FULL_CROP_BOX;
  }

  const useQuantile = allowQuantileTrim !== undefined ? allowQuantileTrim && n >= 3 : n >= 6;
  const trimIdx = useQuantile
    ? Math.min(Math.floor((n - 1) / 2), Math.max(1, Math.round(n * 0.05)))
    : 0;

  const lefts = valid.map((b) => b.left).sort((a, b) => a - b);
  const tops = valid.map((b) => b.top).sort((a, b) => a - b);
  const rights = valid.map((b) => b.right).sort((a, b) => a - b);
  const bottoms = valid.map((b) => b.bottom).sort((a, b) => a - b);

  let left = lefts[trimIdx];
  let top = tops[trimIdx];
  let right = rights[n - 1 - trimIdx];
  let bottom = bottoms[n - 1 - trimIdx];

  if (right - left < MIN_VALID_SPAN) {
    left = lefts[0];
    right = rights[n - 1];
  }
  if (bottom - top < MIN_VALID_SPAN) {
    top = tops[0];
    bottom = bottoms[n - 1];
  }

  return sanitizeCropBox({ left, top, right, bottom });
}

/**
 * Harmonizes left/verso and right/recto parity envelopes within a size class so both parities share
 * identical vertical bounds (`top`, `bottom`), identical horizontal span `(right - left)`, and
 * mirror across the spine whenever only one parity has non-full samples.
 */
export function harmonizeParityEnvelopes(
  versoRaw: CropBox | null,
  rectoRaw: CropBox | null,
): { verso: CropBox; recto: CropBox } {
  const vValid = versoRaw !== null && !isFullCropBox(versoRaw) ? sanitizeCropBox(versoRaw) : null;
  const rValid = rectoRaw !== null && !isFullCropBox(rectoRaw) ? sanitizeCropBox(rectoRaw) : null;
  const vOk = vValid !== null && !isFullCropBox(vValid) ? vValid : null;
  const rOk = rValid !== null && !isFullCropBox(rValid) ? rValid : null;

  if (vOk === null && rOk === null) {
    return { verso: FULL_CROP_BOX, recto: FULL_CROP_BOX };
  }
  if (vOk === null && rOk !== null) {
    return { verso: sanitizeCropBox(mirrorCropBoxHorizontally(rOk)), recto: rOk };
  }
  if (rOk === null && vOk !== null) {
    return { verso: vOk, recto: sanitizeCropBox(mirrorCropBoxHorizontally(vOk)) };
  }

  const v = vOk!;
  const r = rOk!;
  const sharedTop = Math.min(v.top, r.top);
  const sharedBottom = Math.max(v.bottom, r.bottom);
  const sharedH = sharedBottom - sharedTop;
  const sharedW = Math.min(1, Math.max(v.right - v.left, r.right - r.left));

  if (sharedW > NEARLY_FULL_THRESHOLD && sharedH > NEARLY_FULL_THRESHOLD) {
    return { verso: FULL_CROP_BOX, recto: FULL_CROP_BOX };
  }

  const [vLeft, vRight] = expandIntervalWithinUnit(v.left, v.right, sharedW);
  const [rLeft, rRight] = expandIntervalWithinUnit(r.left, r.right, sharedW);

  return {
    verso: { left: vLeft, top: sharedTop, right: vRight, bottom: sharedBottom },
    recto: { left: rLeft, top: sharedTop, right: rRight, bottom: sharedBottom },
  };
}

/**
 * Harmonizes facing `(left, right)` page crops in double-spread mode so both pages share vertical
 * bounds (`top`/`bottom`), symmetric inner-spine framing (`1 - left.right === right.left`), and
 * balanced outer margins without ever clipping ink on either page. If one facing page is
 * `FULL_CROP_BOX` (e.g. blank or uncropped) and its partner is cropped, the `FULL_CROP_BOX` side
 * inherits mirrored horizontal bounds (`left2 = 1 - right1, right2 = 1 - left1`) and identical
 * `top`/`bottom`.
 */
export function balanceSpreadCrops(left: CropBox, right: CropBox): [CropBox, CropBox] {
  const l = sanitizeCropBox(left);
  const r = sanitizeCropBox(right);
  const lFull = isFullCropBox(l);
  const rFull = isFullCropBox(r);
  if (lFull && rFull) {
    return [FULL_CROP_BOX, FULL_CROP_BOX];
  }
  if (lFull) {
    const mirroredLeft = sanitizeCropBox(mirrorCropBoxHorizontally(r));
    return isFullCropBox(mirroredLeft) ? [FULL_CROP_BOX, FULL_CROP_BOX] : [mirroredLeft, r];
  }
  if (rFull) {
    const mirroredRight = sanitizeCropBox(mirrorCropBoxHorizontally(l));
    return isFullCropBox(mirroredRight) ? [FULL_CROP_BOX, FULL_CROP_BOX] : [l, mirroredRight];
  }

  const sharedTop = Math.min(l.top, r.top);
  const sharedBottom = Math.max(l.bottom, r.bottom);
  const sharedSpineTrim = Math.max(0, Math.min(1 - l.right, r.left));
  const sharedOuterTrim = Math.max(0, Math.min(l.left, 1 - r.right));

  const balancedLeft = sanitizeCropBox({
    left: sharedOuterTrim,
    top: sharedTop,
    right: Math.max(l.right, 1 - sharedSpineTrim),
    bottom: sharedBottom,
  });
  const balancedRight = sanitizeCropBox({
    left: Math.min(r.left, sharedSpineTrim),
    top: sharedTop,
    right: Math.max(r.right, 1 - sharedOuterTrim),
    bottom: sharedBottom,
  });

  if (isFullCropBox(balancedLeft) || isFullCropBox(balancedRight)) {
    return [FULL_CROP_BOX, FULL_CROP_BOX];
  }
  return [balancedLeft, balancedRight];
}

function clipPolygonHalfPlane(
  poly: readonly number[],
  inside: (x: number, y: number) => boolean,
  intersect: (ax: number, ay: number, bx: number, by: number) => [number, number],
): number[] {
  const count = poly.length >> 1;
  if (count === 0) {
    return [];
  }
  const out: number[] = [];
  let prevX = poly[(count - 1) * 2];
  let prevY = poly[(count - 1) * 2 + 1];
  let prevIn = inside(prevX, prevY);

  for (let i = 0; i < count; i++) {
    const currX = poly[i * 2];
    const currY = poly[i * 2 + 1];
    const currIn = inside(currX, currY);
    if (currIn) {
      if (!prevIn) {
        const [ix, iy] = intersect(prevX, prevY, currX, currY);
        out.push(ix, iy);
      }
      out.push(currX, currY);
    } else if (prevIn) {
      const [ix, iy] = intersect(prevX, prevY, currX, currY);
      out.push(ix, iy);
    }
    prevX = currX;
    prevY = currY;
    prevIn = currIn;
  }
  return out;
}

/**
 * Clips a 4-corner convex quad `[x0, y0, x1, y1, x2, y2, x3, y3]` against the axis-aligned cropped
 * page rectangle `[minX, maxX] x [minY, maxY]`, returning 0 quads if outside, `[corners]` directly
 * when wholly inside, or 1..3 fan quads when straddling the crop boundary.
 */
export function clipQuadToRect(
  corners: ArrayLike<number>,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): ArrayLike<number>[] {
  if (maxX <= minX || maxY <= minY) {
    return [];
  }
  let qMinX = Infinity;
  let qMaxX = -Infinity;
  let qMinY = Infinity;
  let qMaxY = -Infinity;
  for (let i = 0; i < 4; i++) {
    const x = corners[i * 2];
    const y = corners[i * 2 + 1];
    if (x < qMinX) qMinX = x;
    if (x > qMaxX) qMaxX = x;
    if (y < qMinY) qMinY = y;
    if (y > qMaxY) qMaxY = y;
  }
  // Trivial reject: completely outside the cropped page rect.
  if (qMaxX <= minX + 1e-4 || qMinX >= maxX - 1e-4 || qMaxY <= minY + 1e-4 || qMinY >= maxY - 1e-4) {
    return [];
  }
  // Fast path: wholly inside the cropped page rect (zero allocations).
  if (qMinX >= minX && qMaxX <= maxX && qMinY >= minY && qMaxY <= maxY) {
    return [corners];
  }

  let poly: number[] = [
    corners[0],
    corners[1],
    corners[2],
    corners[3],
    corners[4],
    corners[5],
    corners[6],
    corners[7],
  ];
  poly = clipPolygonHalfPlane(
    poly,
    (x) => x >= minX,
    (ax, ay, bx, by) => {
      const dx = bx - ax;
      const t = Math.abs(dx) > 1e-9 ? (minX - ax) / dx : 0;
      return [minX, ay + t * (by - ay)];
    },
  );
  poly = clipPolygonHalfPlane(
    poly,
    (x) => x <= maxX,
    (ax, ay, bx, by) => {
      const dx = bx - ax;
      const t = Math.abs(dx) > 1e-9 ? (maxX - ax) / dx : 0;
      return [maxX, ay + t * (by - ay)];
    },
  );
  poly = clipPolygonHalfPlane(
    poly,
    (_x, y) => y >= minY,
    (ax, ay, bx, by) => {
      const dy = by - ay;
      const t = Math.abs(dy) > 1e-9 ? (minY - ay) / dy : 0;
      return [ax + t * (bx - ax), minY];
    },
  );
  poly = clipPolygonHalfPlane(
    poly,
    (_x, y) => y <= maxY,
    (ax, ay, bx, by) => {
      const dy = by - ay;
      const t = Math.abs(dy) > 1e-9 ? (maxY - ay) / dy : 0;
      return [ax + t * (bx - ax), maxY];
    },
  );

  const vertexCount = poly.length >> 1;
  if (vertexCount < 3) {
    return [];
  }
  if (vertexCount === 4) {
    return [new Float32Array(poly)];
  }
  const quads: Float32Array[] = [];
  const x0 = poly[0];
  const y0 = poly[1];
  let idx = 1;
  while (idx + 1 < vertexCount) {
    if (idx + 2 < vertexCount) {
      quads.push(
        new Float32Array([
          x0,
          y0,
          poly[idx * 2],
          poly[idx * 2 + 1],
          poly[(idx + 1) * 2],
          poly[(idx + 1) * 2 + 1],
          poly[(idx + 2) * 2],
          poly[(idx + 2) * 2 + 1],
        ]),
      );
      idx += 2;
    } else {
      quads.push(
        new Float32Array([
          x0,
          y0,
          poly[idx * 2],
          poly[idx * 2 + 1],
          poly[(idx + 1) * 2],
          poly[(idx + 1) * 2 + 1],
          poly[(idx + 1) * 2],
          poly[(idx + 1) * 2 + 1],
        ]),
      );
      idx += 1;
    }
  }
  return quads;
}
