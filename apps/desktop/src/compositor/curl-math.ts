/**
 * Pure analytical geometry for physical page-curl deformation in isotropic local sheet coordinates:
 * - Sheet height = `1.0` (`y` in `[0, 1]`, top = `0`, bottom = `1`).
 * - Sheet width  = `a = pageWidth / pageHeight` (`x` in `[0, a]` at rest).
 * - Binding / spine lies at `x = 0` from `S_top = (0, 0)` to `S_bot = (0, 1)`.
 * - Reverse turns and RTL books map symmetrically onto the same canonical sheet via `mirrorX`.
 */

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export type CurlDirection = 'forward' | 'backward';

export interface CurlGeometry {
  /** Constrained corner position in canonical sheet coordinates. */
  readonly target: Point2D;
  /** Initial grab point in canonical sheet coordinates (`x in (0, aspectA]`, `y in [0, 1]`). */
  readonly grab: Point2D;
  /** Cylinder tangent line origin `c` on the flat front plane (`x = 0` in cylinder coordinates). */
  readonly originC: Point2D;
  /** Unit normal `n` pointing from `target` toward `grab` (toward the revealed underlying side). */
  readonly normalN: Point2D;
  /** Dynamic cylinder radius `R >= 0` (`R === 0` at `t = 0` and `t = 1` for zero pop). */
  readonly radiusR: number;
  /** Page width-to-height ratio `a = pageWidth / pageHeight`. */
  readonly aspectA: number;
  /** Normalized turn progress in `[0, 1]`. */
  readonly progress: number;
  readonly direction: CurlDirection;
  readonly isSpread: boolean;
  readonly isRtl: boolean;
  /** True when canonical `+x` is mirrored horizontally (`(direction === 'backward') !== isRtl`). */
  readonly mirrorX: boolean;
}

/** Progress fraction at or above which releasing a pointer drag commits the page turn. */
export const CURL_COMMIT_PROGRESS = 0.38;

/**
 * Calibrated flick velocity threshold in canonical sheet-heights per second (~480 CSS px/s on a
 * 740px page) along the turn direction.
 */
export const CURL_FLICK_VELOCITY = 0.65;

/** Natural duration of a keyboard or navigation-button curl turn, in milliseconds. */
export const PROGRAMMATIC_CURL_DURATION_MS = 440;

/** Shortened duration under rapid keyboard repetition (> 3 turns/sec), in milliseconds. */
export const FAST_CUT_CURL_DURATION_MS = 130;

/** Outer margin band ceiling in CSS pixels and as a fraction of page width. */
export const CURL_MARGIN_MAX_CSS_PX = 84;
export const CURL_MARGIN_WIDTH_FRACTION = 0.16;

const EPSILON = 1e-7;
const SINGLE_EXIT_OVERSHOOT = 1.08;

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) {
    return x < edge0 ? 0 : 1;
  }
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Whether a turn in `(direction, isRtl)` peels from the left outer edge toward the right. */
export function isCurlMirroredX(direction: CurlDirection, isRtl: boolean): boolean {
  return (direction === 'backward') !== isRtl;
}

function projectOntoDisk(
  px: number,
  py: number,
  cx: number,
  cy: number,
  radius: number,
): Point2D {
  const dx = px - cx;
  const dy = py - cy;
  const dist = Math.hypot(dx, dy);
  if (dist <= radius || dist <= EPSILON) {
    return { x: px, y: py };
  }
  const scale = radius / dist;
  return { x: cx + dx * scale, y: cy + dy * scale };
}

/**
 * Exact closed-form Euclidean projection onto the convex intersection of the two spine tether
 * disks `||p - (0, 0)|| <= rTop` and `||p - (0, 1)|| <= rBot`, where `rTop = ||grab - (0, 0)||`
 * and `rBot = ||grab - (0, 1)||`. Because both centers lie on `x = 0`, the two circle boundary
 * intersections are exactly `(+grab.x, grab.y)` and `(-grab.x, grab.y)`.
 */
function projectOntoSpineTethers(
  px: number,
  py: number,
  gx: number,
  gy: number,
  rTop: number,
  rBot: number,
): Point2D {
  const dTop = Math.hypot(px, py);
  const dBot = Math.hypot(px, py - 1);
  if (dTop <= rTop + 1e-12 && dBot <= rBot + 1e-12) {
    return { x: px, y: py };
  }
  const onTop = projectOntoDisk(px, py, 0, 0, rTop);
  if (Math.hypot(onTop.x, onTop.y - 1) <= rBot + 1e-9) {
    return onTop;
  }
  const onBot = projectOntoDisk(px, py, 0, 1, rBot);
  if (Math.hypot(onBot.x, onBot.y) <= rTop + 1e-9) {
    return onBot;
  }
  return { x: px >= 0 ? gx : -gx, y: gy };
}

/**
 * Prevents the turning sheet from detaching from its spine `x = 0` by enforcing the circular
 * tethers from `S_top = (0, 0)` and `S_bot = (0, 1)`:
 * - `||target - S_top|| <= ||grab - S_top||`
 * - `||target - S_bot|| <= ||grab - S_bot||`
 *
 * In double-spread mode (`isSpread = true`), `target.x` can cross `x = 0` down to `-a` while
 * strictly obeying both spine circles so the page lands flat on the opposite leaf.
 * In single-page mode (`isSpread = false`), the spine tethers hold strictly across `[0, a]` on the
 * initial lift and smoothly release past `x < 0` so the fold sweeps completely off the left edge
 * without hanging in the margin on diagonal drags.
 */
export function constrainCurlTarget(
  grab: Point2D,
  pointer: Point2D,
  aspect: number,
  isSpread: boolean,
): Point2D {
  const a = Math.max(1e-4, aspect);
  const gx = clamp(grab.x, 1e-4, a);
  const gy = clamp(grab.y, 0, 1);
  const rTop = Math.hypot(gx, gy);
  const rBot = Math.hypot(gx, gy - 1);
  const px = Math.min(pointer.x, gx);
  const py = pointer.y;

  if (isSpread || px >= 0) {
    return projectOntoSpineTethers(px, py, gx, gy, rTop, rBot);
  }

  // Single-page sweep past `x < 0`: blend smoothly from the spine-tethered arc into a clean exit
  // sweep so diagonal drags never stall with a residual fold inside the left margin.
  const exitLimitX = -Math.max(gx, SINGLE_EXIT_OVERSHOOT * a);
  const sweep = smoothstep(0, exitLimitX, px);
  const guidedY = py + (gy - py) * sweep;
  const tethered = projectOntoSpineTethers(px, guidedY, gx, gy, rTop, rBot);
  const sweptX = clamp(px, -1.35 * a, gx);
  return {
    x: tethered.x + (sweptX - tethered.x) * sweep,
    y: tethered.y,
  };
}

/**
 * Computes analytical cylinder axis `c`, unit normal `n`, and dynamic zero-pop radius `R` from
 * `grab` and `pointer` in canonical sheet space.
 *
 * Guarantees:
 * - `R === 0` when `target === grab` (`t = 0`) and when `progress === 1` (`t = 1`).
 * - `R <= dist / PI` everywhere so `pBack(target) === grab` (1:1 corner lock from the first pixel).
 */
export function computeCurlGeometry(
  grab: Point2D,
  pointer: Point2D,
  aspect: number,
  isSpread: boolean,
  direction: CurlDirection = 'forward',
  isRtl = false,
): CurlGeometry {
  const aspectA = Math.max(1e-4, aspect);
  const safeGrab: Point2D = {
    x: clamp(grab.x, 1e-4, aspectA),
    y: clamp(grab.y, 0, 1),
  };
  const target = constrainCurlTarget(safeGrab, pointer, aspectA, isSpread);
  const mirrorX = isCurlMirroredX(direction, isRtl);

  const vx = safeGrab.x - target.x;
  const vy = safeGrab.y - target.y;
  const dist = Math.hypot(vx, vy);

  const landingSpanX = isSpread
    ? 2 * safeGrab.x
    : safeGrab.x + Math.max(safeGrab.x, SINGLE_EXIT_OVERSHOOT * aspectA);
  const landingProgress = clamp(vx / Math.max(EPSILON, landingSpanX), 0, 1);
  // In single-page mode, dragging across one single-page width (`landingProgress = 0.5`) already
  // represents 72% of the turn gesture so releasing past ~halfway across the page commits naturally.
  const gestureProgress = isSpread
    ? landingProgress
    : landingProgress < 0.5
      ? landingProgress * 1.44
      : 0.72 + (landingProgress - 0.5) * 0.56;
  const liftHint = Math.min(0.12, dist / Math.max(EPSILON, 2 * aspectA));
  const progress = dist <= EPSILON ? 0 : clamp(Math.max(gestureProgress, liftHint), 0, 1);

  if (dist <= EPSILON) {
    return {
      target: safeGrab,
      grab: safeGrab,
      originC: safeGrab,
      normalN: { x: 1, y: 0 },
      radiusR: 0,
      aspectA,
      progress: 0,
      direction,
      isSpread,
      isRtl,
      mirrorX,
    };
  }

  const invDist = 1 / dist;
  const normalN: Point2D = { x: vx * invDist, y: vy * invDist };

  const rTarget = clamp(0.135 * aspectA, 0.06, 0.22);
  const liftEnvelope = smoothstep(0, 0.18, dist / aspectA);
  const landingEnvelope = 1 - smoothstep(0.72, 1.0, landingProgress);
  const radiusR = Math.min(rTarget * liftEnvelope * landingEnvelope, dist / Math.PI);

  const halfPiR = 0.5 * Math.PI * radiusR;
  const originC: Point2D = {
    x: 0.5 * (safeGrab.x + target.x) - halfPiR * normalN.x,
    y: 0.5 * (safeGrab.y + target.y) - halfPiR * normalN.y,
  };

  return {
    target,
    grab: safeGrab,
    originC,
    normalN,
    radiusR,
    aspectA,
    progress,
    direction,
    isSpread,
    isRtl,
    mirrorX,
  };
}

/**
 * Monotonic asymmetric cubic Hermite curve (`s(0) = 0`, `s(1) = 1`, `s'(0) = 1.75`, `s'(1) = 0`)
 * giving crisp immediate liftoff on keypress and cushioned zero-velocity landing.
 */
export function easeProgrammaticCurl(t: number): number {
  const u = clamp(t, 0, 1);
  return u * (1.75 - u * (0.5 + 0.25 * u));
}

/**
 * Evaluates a natural keyboard/button curl trajectory at normalized time `t in [0, 1]`:
 * grabs near the lower outer edge (`y = 0.78`) and arcs slightly upward to a flat landing.
 */
export function evaluateProgrammaticCurl(
  t: number,
  aspect: number,
  isSpread: boolean,
  direction: CurlDirection = 'forward',
  isRtl = false,
): CurlGeometry {
  const a = Math.max(1e-4, aspect);
  const s = easeProgrammaticCurl(t);
  const grab: Point2D = { x: a, y: 0.78 };
  const endX = isSpread ? -a : -SINGLE_EXIT_OVERSHOOT * a;
  const rawX = a + (endX - a) * s;
  const arcLift = 0.14 * Math.sin(Math.PI * s) * (1 - 0.35 * s);
  const pointer: Point2D = { x: rawX, y: 0.78 - arcLift };
  return computeCurlGeometry(grab, pointer, a, isSpread, direction, isRtl);
}

/**
 * Decides whether releasing a pointer drag commits the page turn (`true`) or springs back (`false`).
 * `velocityX` is signed along screen `+X` (leftward `< 0`, rightward `> 0`), in canonical sheet
 * heights per second (or pixel/s, since calibrated threshold is `0.65` sheet-heights/s).
 */
export function shouldCommitCurl(
  progress: number,
  velocityX: number,
  direction: CurlDirection,
  isRtl = false,
): boolean {
  if (progress >= CURL_COMMIT_PROGRESS) {
    return true;
  }
  const turnSign = isCurlMirroredX(direction, isRtl) ? 1 : -1;
  const velocityAlongTurn = velocityX * turnSign;
  return progress > 0.01 && velocityAlongTurn >= CURL_FLICK_VELOCITY;
}

/** Signed perpendicular coordinate `x = dot(q - originC, normalN)` relative to the cylinder tangent. */
export function signedCurlDistance(q: Point2D, geom: CurlGeometry): number {
  return (q.x - geom.originC.x) * geom.normalN.x + (q.y - geom.originC.y) * geom.normalN.y;
}

/**
 * Analytical unrolled sheet point `pBack` for the upper cylinder branch (`0 <= x <= R`) and flat
 * turned backface (`x < 0`). Exact C1 continuous across `x = 0`.
 */
export function evaluateCurledBackPoint(q: Point2D, geom: CurlGeometry): Point2D {
  const x = signedCurlDistance(q, geom);
  const r = geom.radiusR;
  let shift: number;
  if (x <= 0 || r <= EPSILON) {
    shift = Math.PI * r - 2 * x;
  } else {
    const s = clamp(x / r, 0, 1);
    const alphaTop = Math.PI - Math.asin(s);
    shift = alphaTop * r - x;
  }
  return {
    x: q.x + shift * geom.normalN.x,
    y: q.y + shift * geom.normalN.y,
  };
}

/**
 * Analytical unrolled sheet point `pFront` for the lower cylinder branch (`0 <= x <= R`) and flat
 * unturned sheet (`x < 0`). Exact C1 continuous across `x = 0`.
 */
export function evaluateCurledFrontPoint(q: Point2D, geom: CurlGeometry): Point2D {
  const x = signedCurlDistance(q, geom);
  const r = geom.radiusR;
  if (x <= 0 || r <= EPSILON) {
    return q;
  }
  const s = clamp(x / r, 0, 1);
  const alphaBot = Math.asin(s);
  const shift = alphaBot * r - x;
  return {
    x: q.x + shift * geom.normalN.x,
    y: q.y + shift * geom.normalN.y,
  };
}

/** Top-down UV coordinates `(u, v) in [0, 1]^2` for sampling the real backface page in a spread. */
export function sampleSpreadBackfaceUv(
  pBack: Point2D,
  aspectA: number,
  mirrorX = false,
): Point2D {
  const uLocal = 1 - pBack.x / Math.max(1e-4, aspectA);
  return {
    x: mirrorX ? 1 - uLocal : uLocal,
    y: pBack.y,
  };
}
