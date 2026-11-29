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

  it('strictly obeys both spine tether circles S_top=(0,0) and S_bot=(0,1) across all spread drags and single-page sweep', () => {
    const aspect = 0.72;
    const grab = { x: aspect, y: 0.78 };
    const rTop = Math.hypot(grab.x, grab.y);
    const rBot = Math.hypot(grab.x, grab.y - 1);

    for (let px = -2.0; px <= 1.5; px += 0.11) {
      for (let py = -1.2; py <= 2.2; py += 0.13) {
        const constrained = constrainCurlTarget(grab, { x: px, y: py }, aspect, true);
        const distTop = Math.hypot(constrained.x, constrained.y);
        const distBot = Math.hypot(constrained.x, constrained.y - 1);
        expect(distTop).toBeLessThanOrEqual(rTop + 1e-7);
        expect(distBot).toBeLessThanOrEqual(rBot + 1e-7);
        expect(constrained.x).toBeLessThanOrEqual(grab.x + 1e-9);
      }
    }

    // Opposite-page landing on double spread reaches `-aspect` cleanly
    const spreadLanding = constrainCurlTarget(grab, { x: -aspect, y: grab.y }, aspect, true);
    expect(spreadLanding.x).toBeCloseTo(-aspect, 8);
    expect(spreadLanding.y).toBeCloseTo(grab.y, 8);

    // Single-page diagonal drag sweeps completely past the left edge `x < 0` without stalling in margin
    const singleExit = computeCurlGeometry(grab, { x: -1.15 * aspect, y: 0.2 }, aspect, false);
    expect(singleExit.originC.x).toBeLessThan(0);
    expect(singleExit.progress).toBe(1);
    expect(singleExit.radiusR).toBe(0);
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

      // C0 value continuity at x = 0- vs x = 0+
      const backMinus = evaluateCurledBackPoint(minus, geom);
      const backZero = evaluateCurledBackPoint(onTangent, geom);
      const backPlus = evaluateCurledBackPoint(plus, geom);
      expect(backMinus.x).toBeCloseTo(backPlus.x, 5);
      expect(backMinus.y).toBeCloseTo(backPlus.y, 5);

      // C1 derivative continuity dpBack/dx at x = 0- vs x = 0+ (`-normalN` on both sides)
      const dBackLeftX = (backZero.x - backMinus.x) / h;
      const dBackRightX = (backPlus.x - backZero.x) / h;
      const dBackLeftY = (backZero.y - backMinus.y) / h;
      const dBackRightY = (backPlus.y - backZero.y) / h;
      expect(dBackLeftX).toBeCloseTo(-geom.normalN.x, 4);
      expect(dBackRightX).toBeCloseTo(-geom.normalN.x, 4);
      expect(dBackLeftY).toBeCloseTo(-geom.normalN.y, 4);
      expect(dBackRightY).toBeCloseTo(-geom.normalN.y, 4);

      // Lower front branch C1 continuity at x = 0- vs x = 0+ (`0` shift derivative -> `+normalN` in sheet)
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

    // Left outer edge of the opposite page (`q.x = -aspect`) -> `u = 0` of `nextLeft`
    const pBackLeftEdge = evaluateCurledBackPoint({ x: -aspect, y: 0.25 }, landed);
    expect(pBackLeftEdge.x).toBeCloseTo(aspect, 8);
    expect(pBackLeftEdge.y).toBeCloseTo(0.25, 8);
    const uvLeft = sampleSpreadBackfaceUv(pBackLeftEdge, aspect, landed.mirrorX);
    expect(uvLeft.x).toBeCloseTo(0, 8);
    expect(uvLeft.y).toBeCloseTo(0.25, 8);

    // Central spine (`q.x = 0`) -> `u = 1` of `nextLeft`
    const pBackSpine = evaluateCurledBackPoint({ x: -1e-9, y: 0.9 }, landed);
    const uvSpine = sampleSpreadBackfaceUv(pBackSpine, aspect, landed.mirrorX);
    expect(uvSpine.x).toBeCloseTo(1, 7);
    expect(uvSpine.y).toBeCloseTo(0.9, 8);

    // Arbitrary interior point `(uExpected, vExpected)` on the landed left page
    for (const uExpected of [0.1, 0.37, 0.64, 0.88]) {
      const q = { x: -aspect * (1 - uExpected), y: 0.53 };
      const pBack = evaluateCurledBackPoint(q, landed);
      const uv = sampleSpreadBackfaceUv(pBack, aspect, landed.mirrorX);
      expect(uv.x).toBeCloseTo(uExpected, 7);
      expect(uv.y).toBeCloseTo(0.53, 7);
    }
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

    // Mirrored spread landing at t = 1 maps spine (`q.x = 0`) -> `u = 0` of `nextRight` and outer right (`q.x = -a`) -> `u = 1`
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

    // Commit vs. cancel thresholds
    expect(shouldCommitCurl(CURL_COMMIT_PROGRESS, 0, 'forward', false)).toBe(true);
    expect(shouldCommitCurl(CURL_COMMIT_PROGRESS - 0.01, 0, 'forward', false)).toBe(false);
    // LTR forward drags left (`velocityX < 0`)
    expect(shouldCommitCurl(0.12, -(CURL_FLICK_VELOCITY + 0.1), 'forward', false)).toBe(true);
    expect(shouldCommitCurl(0.12, +(CURL_FLICK_VELOCITY + 0.5), 'forward', false)).toBe(false);
    // RTL forward drags right (`velocityX > 0`)
    expect(shouldCommitCurl(0.12, +(CURL_FLICK_VELOCITY + 0.1), 'forward', true)).toBe(true);
    expect(shouldCommitCurl(0.12, -(CURL_FLICK_VELOCITY + 0.5), 'forward', true)).toBe(false);
  });
});
