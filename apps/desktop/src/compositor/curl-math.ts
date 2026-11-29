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

export interface CurlWindVariant {
  readonly grabY: number;
  readonly arcLift: number;
  readonly radiusScale: number;
  readonly durationScale: number;
}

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
export const FAST_CUT_CURL_DURATION_MS = 145;

/** Outer margin band ceiling in CSS pixels and as a fraction of page width. */
export const CURL_MARGIN_MAX_CSS_PX = 84;
export const CURL_MARGIN_WIDTH_FRACTION = 0.16;

const EPSILON = 1e-7;
export const SINGLE_PAGE_EXIT_OVERSHOOT = 1.24;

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
 * Exact closed-form Euclidean projection onto the convex intersection of two spine-centered disks
 * `||p - (0, 0)|| <= rTop` and `||p - (0, 1)|| <= rBot` whose boundary circles intersect at
 * `(±ix, gy)` (since `rTop^2 - rBot^2 = 2 * gy - 1` is invariant under uniform squared-radius
 * reduction `PI * rEst * dist`).
 */
function projectOntoSpineTethers(
  px: number,
  py: number,
  ix: number,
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
  return { x: px >= 0 ? ix : -ix, y: gy };
}

function estimateRadiusForMargin(
  gx: number,
  gy: number,
  cand: Point2D,
  aspectA: number,
  isSpread: boolean,
  radiusScale = 1,
): { dist: number; rEst: number } {
  const vx = Math.max(0, gx - cand.x);
  const vy = gy - cand.y;
  const dist = Math.hypot(vx, vy);
  if (dist <= EPSILON) {
    return { dist: 0, rEst: 0 };
  }
  const landingSpanX = isSpread
    ? 2 * gx
    : gx + Math.max(gx, SINGLE_PAGE_EXIT_OVERSHOOT * aspectA);
  const landingProgress = clamp(vx / Math.max(EPSILON, landingSpanX), 0, 1);
  const rTarget = clamp(0.135 * aspectA, 0.06, 0.22) * clamp(radiusScale, 0.5, 1.5);
  const liftEnvelope = smoothstep(0, 0.18, dist / aspectA);
  const landingEnvelope = 1 - smoothstep(0.72, 1.0, landingProgress);
  const rEst = Math.min(rTarget * liftEnvelope * landingEnvelope, dist / Math.PI);
  return { dist, rEst };
}

function projectWithCylinderArcMargin(
  px: number,
  py: number,
  gx: number,
  gy: number,
  aspectA: number,
  isSpread: boolean,
  radiusScale = 1,
): Point2D {
  const rTopSq0 = gx * gx + gy * gy;
  const rBotSq0 = gx * gx + (gy - 1) * (gy - 1);
  let cand = projectOntoSpineTethers(
    px,
    py,
    gx,
    gy,
    Math.sqrt(rTopSq0),
    Math.sqrt(rBotSq0),
  );
  cand = { x: Math.min(cand.x, gx), y: cand.y };

  // Two fixed-point projection steps reserve exact arc slack `PI * rEst * ||grab - target||`
  // (bounded by `gx^2` so the two spine disks always intersect cleanly at `(0, gy)`) so the
  // cylinder fold never detaches from `S_top = (0, 0)` or `S_bot = (0, 1)`.
  for (let iter = 0; iter < 2; iter++) {
    const { dist, rEst } = estimateRadiusForMargin(gx, gy, cand, aspectA, isSpread, radiusScale);
    const arcSlack = Math.min(gx * gx, Math.PI * rEst * dist);
    const rTopEff = Math.sqrt(Math.max(0, rTopSq0 - arcSlack));
    const rBotEff = Math.sqrt(Math.max(0, rBotSq0 - arcSlack));
    const ix = Math.sqrt(Math.max(0, gx * gx - arcSlack));
    const next = projectOntoSpineTethers(px, py, ix, gy, rTopEff, rBotEff);
    cand = { x: Math.min(next.x, gx), y: next.y };
  }

  return cand;
}

/**
 * Prevents the turning sheet from detaching from its spine `x = 0` by enforcing radius-aware
 * circular tethers from `S_top = (0, 0)` and `S_bot = (0, 1)`:
 * - `||target - S_k||^2 <= max(0, ||grab - S_k||^2 - PI * rEst * ||grab - target||)`
 * - Always guarantees `target.x <= grab.x` (`n_x >= 0`).
 *
 * In double-spread mode (`isSpread = true`), `rEst -> 0` as `progress -> 1` so `target` lands
 * cleanly at `(-a, grab.y)` while keeping `S_top` and `S_bot` anchored throughout the entire turn.
 * In single-page mode (`isSpread = false`), the exact same spine tether holds across `target.x >= 0`
 * and glides smoothly across the left edge (`x < 0`) during the final exit sweep.
 */
export function constrainCurlTarget(
  grab: Point2D,
  pointer: Point2D,
  aspect: number,
  isSpread: boolean,
  radiusScale = 1,
): Point2D {
  const a = Math.max(1e-4, aspect);
  const gx = clamp(grab.x, 1e-4, a);
  const gy = clamp(grab.y, 0, 1);
  const px = Math.min(pointer.x, gx);
  const py = pointer.y;

  if (isSpread || px >= 0) {
    return projectWithCylinderArcMargin(px, py, gx, gy, a, isSpread, radiusScale);
  }

  // Single-page final exit sweep (`px < 0`): smoothly transitions from the radius-aware spine
  // tether at `px = 0` to a full leftward sweep so the fold crosses `x = 0` completely at `t = 1`.
  const exitLimitX = -Math.max(gx, SINGLE_PAGE_EXIT_OVERSHOOT * a);
  const sweep = smoothstep(0, exitLimitX, px);
  const guidedY = py + (gy - py) * sweep;
  const tethered = projectWithCylinderArcMargin(px, guidedY, gx, gy, a, false, radiusScale);
  const sweptX = clamp(px, -1.5 * a, gx);
  return {
    x: Math.min(gx, tethered.x + (sweptX - tethered.x) * sweep),
    y: tethered.y + (gy - tethered.y) * sweep,
  };
}

/**
 * Computes analytical cylinder axis `c`, unit normal `n` (`n.x >= 0`), and dynamic zero-pop radius
 * `R` with an inviolable algebraic spine lock guaranteeing `x(S_top) <= 0` and `x(S_bot) <= 0`.
 */
export function computeCurlGeometry(
  grab: Point2D,
  pointer: Point2D,
  aspect: number,
  isSpread: boolean,
  direction: CurlDirection = 'forward',
  isRtl = false,
  radiusScale = 1,
): CurlGeometry {
  const aspectA = Math.max(1e-4, aspect);
  const safeGrab: Point2D = {
    x: clamp(grab.x, 1e-4, aspectA),
    y: clamp(grab.y, 0, 1),
  };
  const constrained = constrainCurlTarget(safeGrab, pointer, aspectA, isSpread, radiusScale);
  const target: Point2D = {
    x: Math.min(constrained.x, safeGrab.x),
    y: constrained.y,
  };
  const mirrorX = isCurlMirroredX(direction, isRtl);

  const vx = Math.max(0, safeGrab.x - target.x);
  const vy = safeGrab.y - target.y;
  const dist = Math.hypot(vx, vy);

  const landingSpanX = isSpread
    ? 2 * safeGrab.x
    : safeGrab.x + Math.max(safeGrab.x, SINGLE_PAGE_EXIT_OVERSHOOT * aspectA);
  const landingProgress = clamp(vx / Math.max(EPSILON, landingSpanX), 0, 1);
  // In single-page mode, dragging across ~half the page width crosses `CURL_COMMIT_PROGRESS = 0.38`
  // naturally while reaching exact `progress = 1` at the full exit sweep (`landingProgress = 1`).
  const gestureProgress = isSpread
    ? landingProgress
    : landingProgress < 0.5
      ? landingProgress * 1.64
      : 0.82 + (landingProgress - 0.5) * 0.36;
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
  const normalN: Point2D = { x: Math.max(0, vx * invDist), y: vy * invDist };

  const rTarget = clamp(0.135 * aspectA, 0.06, 0.22) * clamp(radiusScale, 0.5, 1.5);
  const liftEnvelope = smoothstep(0, 0.18, dist / aspectA);
  const landingEnvelope = 1 - smoothstep(0.72, 1.0, landingProgress);
  const rDesired = Math.min(rTarget * liftEnvelope * landingEnvelope, dist / Math.PI);

  const midX = 0.5 * (safeGrab.x + target.x);
  const midY = 0.5 * (safeGrab.y + target.y);
  // `-dot(S_k - mid, n)` for S_top = (0, 0) and S_bot = (0, 1):
  const clearanceTop = midX * normalN.x + midY * normalN.y;
  const clearanceBot = midX * normalN.x + (midY - 1) * normalN.y;
  const spineClearance = Math.min(clearanceTop, clearanceBot);
  const rSpineMax = (2 / Math.PI) * Math.max(0, spineClearance);

  let radiusR: number;
  if (isSpread || target.x >= 0) {
    radiusR = Math.min(rDesired, rSpineMax);
  } else {
    // Single-page exit sweep (`target.x < 0`): smoothly releases the spine lock as the fold exits `x = 0`.
    const exitLimitX = -Math.max(safeGrab.x, SINGLE_PAGE_EXIT_OVERSHOOT * aspectA);
    const exitPhase = smoothstep(0, 0.45 * exitLimitX, target.x);
    const cap = rSpineMax + (rDesired - rSpineMax) * exitPhase;
    radiusR = Math.min(rDesired, Math.max(0, cap));
  }

  const halfPiR = 0.5 * Math.PI * radiusR;
  const originC: Point2D = {
    x: midX - halfPiR * normalN.x,
    y: midY - halfPiR * normalN.y,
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
 * Pure deterministic "wind in the pages" harmonic generator (zero `Math.random()`).
 * - At `speedNorm ~ 0` (isolated turns): `grabY` breathes gently in `[0.68, 0.82]` with subtle
 *   curvature/duration variation so consecutive turns never look mechanical.
 * - As `speedNorm -> 1` (held-key or fast-wheel riffle): low-frequency harmonic waves sweep `grabY`
 *   across `[0.24, 0.84]`, `arcLift` across `[-0.08, +0.10]`, `radiusScale` across `[0.86, 1.18]`,
 *   and `durationScale` across `[0.92, 1.08]`.
 */
export function windVariantForTurn(
  pageIndex: number,
  turnSeq: number,
  speedNorm: number,
): CurlWindVariant {
  const s = clamp(speedNorm, 0, 1);
  const w1 = Math.sin(turnSeq * 0.73);
  const w2 = Math.sin(turnSeq * 1.91 + pageIndex * 0.37);
  const w3 = Math.cos(turnSeq * 1.13 + pageIndex * 0.23);

  const primaryWave = clamp(0.62 * w1 + 0.38 * w2, -1, 1);
  const secondaryWave = clamp(0.55 * w2 + 0.45 * w3, -1, 1);

  const calmGrabY = 0.75 + 0.07 * primaryWave;
  const gustGrabY = 0.54 + 0.30 * primaryWave;

  const calmArcLift = 0.12 + 0.02 * secondaryWave;
  const gustArcLift = 0.01 + 0.09 * secondaryWave;

  const calmRadiusScale = 1.0 + 0.04 * secondaryWave;
  const gustRadiusScale = 1.02 + 0.16 * secondaryWave;

  const calmDurationScale = 1.0 + 0.025 * w3;
  const gustDurationScale = 1.0 + 0.08 * w3;

  return {
    grabY: clamp(calmGrabY + (gustGrabY - calmGrabY) * s, 0.24, 0.84),
    arcLift: clamp(calmArcLift + (gustArcLift - calmArcLift) * s, -0.08, 0.14),
    radiusScale: clamp(calmRadiusScale + (gustRadiusScale - calmRadiusScale) * s, 0.86, 1.18),
    durationScale: clamp(calmDurationScale + (gustDurationScale - calmDurationScale) * s, 0.92, 1.08),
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
 * Evaluates a natural keyboard/button/wheel curl trajectory at normalized time `t in [0, 1]`,
 * modulated optionally by deterministic `CurlWindVariant`.
 */
export function evaluateProgrammaticCurl(
  t: number,
  aspect: number,
  isSpread: boolean,
  direction: CurlDirection = 'forward',
  isRtl = false,
  variant?: CurlWindVariant,
): CurlGeometry {
  const a = Math.max(1e-4, aspect);
  const s = easeProgrammaticCurl(t);
  const grabY = clamp(variant?.grabY ?? 0.78, 0.08, 0.92);
  const baseLift = variant?.arcLift ?? 0.14;
  const radiusScale = variant?.radiusScale ?? 1;

  const grab: Point2D = { x: a, y: grabY };
  const endX = isSpread ? -a : -SINGLE_PAGE_EXIT_OVERSHOOT * a;
  const rawX = a + (endX - a) * s;
  const arcLift = baseLift * Math.sin(Math.PI * s) * (1 - 0.35 * s);
  const pointer: Point2D = { x: rawX, y: grabY - arcLift };
  return computeCurlGeometry(grab, pointer, a, isSpread, direction, isRtl, radiusScale);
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
