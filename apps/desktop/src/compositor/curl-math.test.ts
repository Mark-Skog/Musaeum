import { describe, expect, it } from 'vitest';

import {
  computeCurlGeometry,
  constrainCurlTarget,
  CURL_COMMIT_PROGRESS,
  CURL_FLICK_VELOCITY,
  evaluateCurledBackPoint,
  evaluateCurledFrontPoint,
  evaluateProgrammaticCurl,
  isCurlMirroredX,
  sampleSpreadBackfaceUv,
  shouldCommitCurl,
  signedCurlDistance,
  windVariantForTurn,
} from './curl-math';

describe('curl-math analytical page-curl geometry', () => {
  it('guarantees radius 0 at t = 0 and t = 1 (zero pop) and locks the grabbed corner 1:1 to target', () => {
    const aspect = 0.75;
    const atStart = evaluateProgrammaticCurl(0, aspect, true, 'forward', false);
    expect(atStart.radiusR).toBe(0);
    expect(atStart.progress).toBe(0);
    expect(atStart.target).toEqual(atStart.grab);

    const atStartSingle = evaluateProgrammaticCurl(0, aspect, false, 'forward', false);
    expect(atStartSingle.radiusR).toBe(0);
    expect(atStartSingle.progress).toBe(0);

    const atEndSpread = evaluateProgrammaticCurl(1, aspect, true, 'forward', false);
    expect(atEndSpread.radiusR).toBe(0);
    expect(atEndSpread.progress).toBe(1);
    expect(atEndSpread.target.x).toBeCloseTo(-aspect, 8);
    expect(atEndSpread.originC.x).toBeCloseTo(0, 8);

    const atEndSingle = evaluateProgrammaticCurl(1, aspect, false, 'forward', false);
    expect(atEndSingle.radiusR).toBe(0);
    expect(atEndSingle.progress).toBe(1);

    // 1:1 corner lock from the first subpixel of drag: `pBack(target) === grab`
    const grab = { x: aspect, y: 0.82 };
    for (const dx of [0.0005, 0.005, 0.04, 0.25, 0.7, 1.35]) {
      const geom = computeCurlGeometry(
        grab,
        { x: grab.x - dx, y: grab.y - 0.08 * dx },
        aspect,
        true,
      );
      expect(geom.radiusR).toBeLessThanOrEqual(
        Math.hypot(grab.x - geom.target.x, grab.y - geom.target.y) / Math.PI + 1e-12,
      );
      const mapped = evaluateCurledBackPoint(geom.target, geom);
      expect(mapped.x).toBeCloseTo(grab.x, 7);
      expect(mapped.y).toBeCloseTo(grab.y, 7);
    }
  });

  it('never detaches S_top=(0,0) or S_bot=(0,1) and never invades [-a,0]x[0,1] across an exhaustive extreme cursor grid', () => {
    const aspects = [0.55, 0.75, 1.15];
    const grabXFactors = [0.84, 1.0];
    const grabYs = [0.02, 0.18, 0.5, 0.78, 0.98];
    const pointerXs = [-3.0, -1.5, -0.75, -0.35, -0.02, 0.0, 0.15, 0.5, 0.74, 1.5];
    const pointerYs = [-2.5, -0.8, -0.1, 0.0, 0.25, 0.5, 0.85, 1.0, 1.15, 2.5];

    for (const aspect of aspects) {
      const sTop = { x: 0, y: 0 };
      const sBot = { x: 0, y: 1 };
      const oppCorners = [
        { x: 0, y: 0 },
        { x: 0, y: 1 },
        { x: -aspect, y: 0 },
        { x: -aspect, y: 1 },
      ];

      for (const gxFactor of grabXFactors) {
        for (const gy of grabYs) {
          const grab = { x: aspect * gxFactor, y: gy };
          const rTop = Math.hypot(grab.x, grab.y);
          const rBot = Math.hypot(grab.x, grab.y - 1);

          for (const px of pointerXs) {
            for (const py of pointerYs) {
              const geom = computeCurlGeometry(
                grab,
                { x: px, y: py },
                aspect,
                true,
                'forward',
                false,
                1.18,
              );

              // Both circular tethers hold
              expect(Math.hypot(geom.target.x, geom.target.y)).toBeLessThanOrEqual(rTop + 1e-6);
              expect(Math.hypot(geom.target.x, geom.target.y - 1)).toBeLessThanOrEqual(rBot + 1e-6);
              expect(geom.normalN.x).toBeGreaterThanOrEqual(0);

              // Inviolable spine lock: dot(S_top - originC, normalN) <= 1e-6 and dot(S_bot - originC, normalN) <= 1e-6
              expect(signedCurlDistance(sTop, geom)).toBeLessThanOrEqual(1e-6);
              expect(signedCurlDistance(sBot, geom)).toBeLessThanOrEqual(1e-6);

              // All 4 corners of the static opposite page `[-a, 0] x [0, 1]` stay strictly in `x <= 1e-6`
              for (const corner of oppCorners) {
                expect(signedCurlDistance(corner, geom)).toBeLessThanOrEqual(1e-6);
              }
            }
          }

          // Exact flat landing at `(-grab.x, grab.y)` in double-spread mode
          const spreadLanding = constrainCurlTarget(grab, { x: -grab.x, y: grab.y }, aspect, true);
          expect(spreadLanding.x).toBeCloseTo(-grab.x, 7);
          expect(spreadLanding.y).toBeCloseTo(grab.y, 7);
        }
      }

      // Single-page mode: spine stays locked while `target.x >= 0`, and fold exits completely past `x < 0` at `t = 1`
      const singleGrab = { x: aspect, y: 0.08 };
      for (const py of [-1.5, 0.0, 0.5, 1.0, 2.2]) {
        const midPull = computeCurlGeometry(singleGrab, { x: 0.25 * aspect, y: py }, aspect, false);
        expect(signedCurlDistance(sTop, midPull)).toBeLessThanOrEqual(1e-6);
        expect(signedCurlDistance(sBot, midPull)).toBeLessThanOrEqual(1e-6);
      }
      const singleExit = computeCurlGeometry(singleGrab, { x: -1.3 * aspect, y: 1.8 }, aspect, false);
      expect(singleExit.originC.x).toBeLessThan(0);
      expect(singleExit.progress).toBe(1);
      expect(singleExit.radiusR).toBe(0);
      // Every corner of the active single page `[0, a] x [0, 1]` lies strictly in `x > R` at `t = 1` (100% revealed)
      for (const corner of [
        { x: 0, y: 0 },
        { x: 0, y: 1 },
        { x: aspect, y: 0 },
        { x: aspect, y: 1 },
      ]) {
        expect(signedCurlDistance(corner, singleExit)).toBeGreaterThan(singleExit.radiusR);
      }
    }
  });

  it('maintains exact C0 and C1 continuity of pBack and pFront across the cylinder tangent x = 0', () => {
    const geom = evaluateProgrammaticCurl(0.42, 0.75, true, 'forward', false);
    expect(geom.radiusR).toBeGreaterThan(0.05);

    const perp = { x: -geom.normalN.y, y: geom.normalN.x };
    for (const offsetAlongAxis of [-0.25, 0, 0.18, 0.35]) {
      const onTangent = {
        x: geom.originC.x + offsetAlongAxis * perp.x,
        y: geom.originC.y + offsetAlongAxis * perp.y,
      };
      expect(signedCurlDistance(onTangent, geom)).toBeCloseTo(0, 10);

      const h = 1e-6;
      const minus = {
        x: onTangent.x - h * geom.normalN.x,
        y: onTangent.y - h * geom.normalN.y,
      };
      const plus = {
        x: onTangent.x + h * geom.normalN.x,
        y: onTangent.y + h * geom.normalN.y,
      };

      const backMinus = evaluateCurledBackPoint(minus, geom);
      const backZero = evaluateCurledBackPoint(onTangent, geom);
      const backPlus = evaluateCurledBackPoint(plus, geom);
      expect(backMinus.x).toBeCloseTo(backPlus.x, 5);
      expect(backMinus.y).toBeCloseTo(backPlus.y, 5);

      const dBackLeftX = (backZero.x - backMinus.x) / h;
      const dBackRightX = (backPlus.x - backZero.x) / h;
      const dBackLeftY = (backZero.y - backMinus.y) / h;
      const dBackRightY = (backPlus.y - backZero.y) / h;
      expect(dBackLeftX).toBeCloseTo(-geom.normalN.x, 4);
      expect(dBackRightX).toBeCloseTo(-geom.normalN.x, 4);
      expect(dBackLeftY).toBeCloseTo(-geom.normalN.y, 4);
      expect(dBackRightY).toBeCloseTo(-geom.normalN.y, 4);

      const frontMinus = evaluateCurledFrontPoint(minus, geom);
      const frontZero = evaluateCurledFrontPoint(onTangent, geom);
      const frontPlus = evaluateCurledFrontPoint(plus, geom);
      const dFrontLeftX = (frontZero.x - frontMinus.x) / h;
      const dFrontRightX = (frontPlus.x - frontZero.x) / h;
      expect(dFrontLeftX).toBeCloseTo(dFrontRightX, 4);
    }
  });

  it('maps double-spread backface UVs via (1 - u, v) so landing at t = 1 aligns pixel-for-pixel without mirroring', () => {
    const aspect = 0.75;
    const landed = evaluateProgrammaticCurl(1, aspect, true, 'forward', false);

    const pBackLeftEdge = evaluateCurledBackPoint({ x: -aspect, y: 0.25 }, landed);
    expect(pBackLeftEdge.x).toBeCloseTo(aspect, 8);
    expect(pBackLeftEdge.y).toBeCloseTo(0.25, 8);
    const uvLeft = sampleSpreadBackfaceUv(pBackLeftEdge, aspect, landed.mirrorX);
    expect(uvLeft.x).toBeCloseTo(0, 8);
    expect(uvLeft.y).toBeCloseTo(0.25, 8);

    const pBackSpine = evaluateCurledBackPoint({ x: -1e-9, y: 0.9 }, landed);
    const uvSpine = sampleSpreadBackfaceUv(pBackSpine, aspect, landed.mirrorX);
    expect(uvSpine.x).toBeCloseTo(1, 7);
    expect(uvSpine.y).toBeCloseTo(0.9, 8);

    for (const uExpected of [0.1, 0.37, 0.64, 0.88]) {
      const q = { x: -aspect * (1 - uExpected), y: 0.53 };
      const pBack = evaluateCurledBackPoint(q, landed);
      const uv = sampleSpreadBackfaceUv(pBack, aspect, landed.mirrorX);
      expect(uv.x).toBeCloseTo(uExpected, 7);
      expect(uv.y).toBeCloseTo(0.53, 7);
    }
  });

  it('generates 100% deterministic organic wind variants for calm turns and fast riffle bursts while preserving spine invariants', () => {
    // Deterministic: identical inputs always produce bit-identical outputs
    expect(windVariantForTurn(7, 12, 0.85)).toEqual(windVariantForTurn(7, 12, 0.85));

    // Calm isolated turns (`speedNorm = 0`) stay in ergonomic `[0.68, 0.82]` grabY band
    const calmYs = new Set<number>();
    for (let seq = 0; seq < 20; seq++) {
      const calm = windVariantForTurn(seq, seq, 0);
      expect(calm.grabY).toBeGreaterThanOrEqual(0.68 - 1e-9);
      expect(calm.grabY).toBeLessThanOrEqual(0.82 + 1e-9);
      calmYs.add(Number(calm.grabY.toFixed(4)));
    }
    expect(calmYs.size).toBeGreaterThan(5);

    // Fast riffle bursts (`speedNorm = 1`) wave broadly across upper and lower sheet regions
    let minGustY = Infinity;
    let maxGustY = -Infinity;
    let minLift = Infinity;
    let maxLift = -Infinity;
    for (let seq = 0; seq < 40; seq++) {
      const gust = windVariantForTurn(seq * 2, seq, 1);
      expect(gust.grabY).toBeGreaterThanOrEqual(0.24 - 1e-9);
      expect(gust.grabY).toBeLessThanOrEqual(0.84 + 1e-9);
      expect(gust.radiusScale).toBeGreaterThanOrEqual(0.86 - 1e-9);
      expect(gust.radiusScale).toBeLessThanOrEqual(1.18 + 1e-9);
      expect(gust.durationScale).toBeGreaterThanOrEqual(0.92 - 1e-9);
      expect(gust.durationScale).toBeLessThanOrEqual(1.08 + 1e-9);
      minGustY = Math.min(minGustY, gust.grabY);
      maxGustY = Math.max(maxGustY, gust.grabY);
      minLift = Math.min(minLift, gust.arcLift);
      maxLift = Math.max(maxLift, gust.arcLift);

      // Every wind trajectory sample strictly preserves the double-spread spine lock and zero-pop ends
      expect(evaluateProgrammaticCurl(0, 0.75, true, 'forward', false, gust).radiusR).toBe(0);
      expect(evaluateProgrammaticCurl(1, 0.75, true, 'forward', false, gust).radiusR).toBe(0);
      for (const t of [0.15, 0.4, 0.65, 0.9]) {
        const g = evaluateProgrammaticCurl(t, 0.75, true, 'forward', false, gust);
        expect(signedCurlDistance({ x: 0, y: 0 }, g)).toBeLessThanOrEqual(1e-6);
        expect(signedCurlDistance({ x: 0, y: 1 }, g)).toBeLessThanOrEqual(1e-6);
      }
    }
    expect(minGustY).toBeLessThan(0.32);
    expect(maxGustY).toBeGreaterThan(0.76);
    expect(minLift).toBeLessThan(-0.03);
    expect(maxLift).toBeGreaterThan(0.06);
  });

  it('maintains full symmetry across LTR/RTL and forward/backward turns, plus commit/cancel flick thresholds', () => {
    expect(isCurlMirroredX('forward', false)).toBe(false);
    expect(isCurlMirroredX('backward', false)).toBe(true);
    expect(isCurlMirroredX('forward', true)).toBe(true);
    expect(isCurlMirroredX('backward', true)).toBe(false);

    const ltrForward = evaluateProgrammaticCurl(0.5, 0.75, true, 'forward', false);
    const rtlForward = evaluateProgrammaticCurl(0.5, 0.75, true, 'forward', true);
    expect(ltrForward.mirrorX).toBe(false);
    expect(rtlForward.mirrorX).toBe(true);
    expect(rtlForward.radiusR).toBeCloseTo(ltrForward.radiusR, 10);
    expect(rtlForward.originC).toEqual(ltrForward.originC);
    expect(rtlForward.normalN).toEqual(ltrForward.normalN);

    const rtlLanded = evaluateProgrammaticCurl(1, 0.75, true, 'forward', true);
    const uvAtSpine = sampleSpreadBackfaceUv(
      evaluateCurledBackPoint({ x: -1e-9, y: 0.4 }, rtlLanded),
      0.75,
      rtlLanded.mirrorX,
    );
    const uvAtOuterRight = sampleSpreadBackfaceUv(
      evaluateCurledBackPoint({ x: -0.75, y: 0.4 }, rtlLanded),
      0.75,
      rtlLanded.mirrorX,
    );
    expect(uvAtSpine.x).toBeCloseTo(0, 7);
    expect(uvAtOuterRight.x).toBeCloseTo(1, 7);

    expect(shouldCommitCurl(CURL_COMMIT_PROGRESS, 0, 'forward', false)).toBe(true);
    expect(shouldCommitCurl(CURL_COMMIT_PROGRESS - 0.01, 0, 'forward', false)).toBe(false);
    expect(shouldCommitCurl(0.12, -(CURL_FLICK_VELOCITY + 0.1), 'forward', false)).toBe(true);
    expect(shouldCommitCurl(0.12, +(CURL_FLICK_VELOCITY + 0.5), 'forward', false)).toBe(false);
    expect(shouldCommitCurl(0.12, +(CURL_FLICK_VELOCITY + 0.1), 'forward', true)).toBe(true);
    expect(shouldCommitCurl(0.12, -(CURL_FLICK_VELOCITY + 0.5), 'forward', true)).toBe(false);
  });
});
