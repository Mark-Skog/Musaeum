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
 * Harmonizes facing `(left, right)` page crops in double-spread mode so both pages share vertical
 * bounds (`top`/`bottom`), symmetric inner-spine framing (`1 - left.right === right.left`), and
 * balanced outer margins without ever clipping ink on either page.
 */
export function balanceSpreadCrops(left: CropBox, right: CropBox): [CropBox, CropBox] {
  const l = sanitizeCropBox(left);
  const r = sanitizeCropBox(right);
  if (isFullCropBox(l) || isFullCropBox(r)) {
    return [l, r];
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
