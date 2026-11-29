import { describe, expect, it } from 'vitest';

import { type DocumentShape, Reader, type ReadingSnapshot } from './reader';
import { PlacedPages } from './view';

// Three portrait pages, a landscape plate, two more portrait pages.
const widths = new Float32Array([600, 600, 600, 1000, 600, 600]);
const heights = new Float32Array([800, 800, 800, 700, 800, 800]);

function shape(direction: 'L2R' | 'R2L' | null = null, pageCount?: number): DocumentShape {
  if (pageCount !== undefined) {
    const w = new Float32Array(pageCount).fill(600);
    const h = new Float32Array(pageCount).fill(800);
    return { widths: w, heights: h, pageLayout: null, direction };
  }
  return { widths, heights, pageLayout: null, direction };
}

interface Setup {
  reducedMotion?: boolean;
  saved?: ReadingSnapshot;
  direction?: 'L2R' | 'R2L';
  pageCount?: number;
}

function reader(options: Setup = {}): Reader {
  const created = new Reader(
    shape(options.direction ?? null, options.pageCount),
    {
      devicePixelRatio: 1,
      comfortableScale: 1.5,
      prefersReducedMotion: options.reducedMotion ?? false,
    },
    options.saved ?? null,
  );
  created.resize(1000, 800);
  return created;
}

function shown(subject: Reader): { page: number; x: number; y: number; w: number; h: number }[] {
  const out = new PlacedPages();
  subject.placeCurrent(out);
  return Array.from({ length: out.count }, (_, at) => ({
    page: out.pages[at],
    x: out.x[at],
    y: out.y[at],
    w: widths[out.pages[at]] * out.scales[at],
    h: heights[out.pages[at]] * out.scales[at],
  }));
}

function runFor(subject: Reader, from: number, ms: number): number {
  let now = from;
  subject.advance(now);
  while (now < from + ms) {
    now += 8;
    subject.advance(now);
  }
  return now;
}

type WheelArgument = Parameters<Reader['wheel']>[0];

const wheel = (timeMs: number, deltaY: number, extra: Partial<WheelArgument> = {}) => ({
  deltaX: 0,
  deltaY,
  deltaMode: 0,
  ctrlKey: false,
  x: 500,
  y: 400,
  timeMs,
  ...extra,
});

describe('the reading mode', () => {
  it('is paginated with or without animation, or continuous with none at all', () => {
    const subject = reader();
    expect(subject.mode).toEqual({ kind: 'paginated', animate: true });

    subject.setMode('continuous');
    expect(subject.mode).toEqual({ kind: 'continuous' });
    expect('animate' in subject.mode).toBe(false);

    // Changing the preference meanwhile does not give continuous reading an animation...
    subject.setAnimation(false);
    expect(subject.mode).toEqual({ kind: 'continuous' });
    // ...and going back to paginated reading brings the preference back.
    subject.setMode('paginated');
    expect(subject.mode).toEqual({ kind: 'paginated', animate: false });
    subject.setMode('continuous');
    subject.setMode('paginated');
    expect(subject.mode).toEqual({ kind: 'paginated', animate: false });
  });

  it('starts without the page turn for someone who asked for less motion', () => {
    expect(reader({ reducedMotion: true }).mode).toEqual({ kind: 'paginated', animate: false });
  });

  it('supports curl, slide, and none pageTurnStyle while preserving user choice across reduced motion', () => {
    const subject = reader();
    expect(subject.effectivePageTurnStyle).toBe('curl');
    expect(subject.preferredPageTurnStyle).toBe('curl');

    subject.setPageTurnStyle('slide');
    expect(subject.effectivePageTurnStyle).toBe('slide');
    expect(subject.mode).toEqual({ kind: 'paginated', animate: true });

    // Reduced motion forces effective style to 'none' without altering `animationPreference` or `preferredPageTurnStyle`
    subject.setReducedMotion(true);
    expect(subject.effectivePageTurnStyle).toBe('none');
    expect(subject.animationPreference).toBe(true);
    expect(subject.preferredPageTurnStyle).toBe('slide');
    expect(subject.mode).toEqual({ kind: 'paginated', animate: false });

    // Restoring full motion brings back 'slide'
    subject.setReducedMotion(false);
    expect(subject.effectivePageTurnStyle).toBe('slide');
    expect(subject.mode).toEqual({ kind: 'paginated', animate: true });

    // Explicit 'none' turns animation off
    subject.setPageTurnStyle('none');
    expect(subject.effectivePageTurnStyle).toBe('none');
    expect(subject.animationPreference).toBe(false);
    expect(subject.mode).toEqual({ kind: 'paginated', animate: false });
  });

  it('comes back exactly as it was saved', () => {
    const saved: ReadingSnapshot = {
      page: 4,
      u: 0,
      v: 0.5,
      progress: 0,
      mode: 'continuous',
      pageTurnAnimation: false,
      zoom: 1.2,
      spreads: 'single',
    };
    const subject = reader({ saved });
    expect(subject.mode).toEqual({ kind: 'continuous' });
    expect(subject.animationPreference).toBe(false);
    expect(subject.zoomFactor).toBe(1.2);
    expect(subject.locator).toEqual({ page: 4, u: 0, v: 0.5 });
    expect(subject.snapshot()).toMatchObject({
      page: 4,
      v: 0.5,
      progress: 4.5 / 6,
      mode: 'continuous',
    });
  });
});

describe('turning pages', () => {
  it('swaps in the same frame when the animation is off', () => {
    const subject = reader();
    subject.setAnimation(false);
    subject.key('ArrowRight', false, false, 0);
    // No frame has advanced, and the next page is already the only one shown.
    expect(shown(subject).map((page) => page.page)).toEqual([1]);
    expect(subject.locator.page).toBe(1);
  });

  it('slides on a spring when the animation is on, and lands exactly', () => {
    const subject = reader();
    subject.key('ArrowRight', false, false, 0);
    expect(shown(subject).map((page) => page.page)).toEqual([0]);
    subject.advance(0);
    subject.advance(16);
    const during = shown(subject).map((page) => page.page);
    expect(during).toEqual([0, 1]);
    runFor(subject, 16, 1000);
    expect(subject.isMoving()).toBe(false);
    expect(subject.stripPosition).toBe(1016);
    expect(shown(subject).map((page) => page.page)).toEqual([1]);
  });

  it('follows a dragging finger exactly', () => {
    const subject = reader();
    subject.pointerDown(500, 400, 0);
    subject.pointerMove(400, 400, 16);
    expect(subject.stripPosition).toBe(100);
    subject.pointerMove(437.5, 400, 32);
    expect(subject.stripPosition).toBe(62.5);
  });

  it('settles back from a short slow drag and goes on from a long one', () => {
    const subject = reader();
    subject.pointerDown(500, 400, 0);
    for (let step = 1; step <= 10; step++) {
      subject.pointerMove(500 - 5 * step, 400, 16 * step);
    }
    subject.pointerUp(170);
    runFor(subject, 170, 1000);
    expect(subject.currentScreen).toBe(0);
    expect(subject.stripPosition).toBe(0);

    subject.pointerDown(500, 400, 2000);
    for (let step = 1; step <= 100; step++) {
      subject.pointerMove(500 - 4 * step, 400, 2000 + 16 * step);
    }
    subject.pointerUp(3610);
    runFor(subject, 3610, 1000);
    expect(subject.currentScreen).toBe(1);
    expect(subject.stripPosition).toBe(1016);
  });

  it('lets a finger catch a sliding page exactly where it is', () => {
    const subject = reader();
    subject.key('ArrowRight', false, false, 0);
    subject.advance(0);
    subject.advance(100);
    const caught = subject.stripPosition;
    expect(caught).toBeGreaterThan(0);
    expect(caught).toBeLessThan(1016);
    subject.pointerDown(500, 400, 100);
    expect(subject.stripPosition).toBe(caught);
    subject.advance(200);
    expect(subject.stripPosition).toBe(caught);
  });

  it('turns the other way when reading right to left', () => {
    const subject = reader({ direction: 'R2L' });
    subject.setAnimation(false);
    subject.key('ArrowLeft', false, false, 0);
    expect(subject.locator.page).toBe(1);

    const sliding = reader({ direction: 'R2L' });
    sliding.pointerDown(500, 400, 0);
    sliding.pointerMove(600, 400, 16);
    expect(sliding.stripPosition).toBe(100);
    // The next page comes in from the left.
    const next = shown(sliding).find((page) => page.page === 1);
    expect(next).toBeDefined();
    expect(next!.x + next!.w).toBeLessThan(200);
  });
});

describe('the position', () => {
  it('survives switching modes back and forth, exactly', () => {
    const subject = reader();
    subject.setMode('continuous');
    subject.scrollTo(1234.567);
    const top = subject.scrollPt;
    const locator = { ...subject.locator };
    expect(locator.page).toBe(1);
    expect(locator.v).toBeGreaterThan(0);

    subject.setMode('paginated');
    expect(shown(subject).map((page) => page.page)).toEqual([1]);
    subject.setMode('continuous');
    expect(subject.locator).toEqual(locator);
    expect(subject.scrollPt).toBeCloseTo(top, 9);
  });

  it('never cuts a landscape page off in continuous reading', () => {
    const subject = reader();
    subject.setMode('continuous');
    subject.scrollTo(2000);
    const plate = shown(subject).find((page) => page.page === 3)!;
    expect(plate.x).toBeGreaterThanOrEqual(0);
    expect(plate.x + plate.w).toBeLessThanOrEqual(1000);
  });

  it('keeps the point under the pointer still while zooming', () => {
    const subject = reader();
    subject.setMode('continuous');
    subject.scrollTo(500);
    const pointUnder = (x: number, y: number): { page: number; u: number; v: number } => {
      const inside = (p: { x: number; y: number; w: number; h: number }): boolean =>
        x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h;
      const page = shown(subject).find(inside)!;
      return { page: page.page, u: (x - page.x) / page.w, v: (y - page.y) / page.h };
    };
    const before = pointUnder(300, 200);
    subject.setZoom(2, 0, { x: 300, y: 200 }, false);
    const after = pointUnder(300, 200);
    expect(after.page).toBe(before.page);
    expect(after.u).toBeCloseTo(before.u, 6);
    expect(after.v).toBeCloseTo(before.v, 6);
  });
});

describe('continuous scrolling', () => {
  it('smooths a mouse wheel, and follows a trackpad exactly', () => {
    const subject = reader();
    subject.setMode('continuous');
    subject.advance(0);
    subject.wheel(wheel(0, 100));
    expect(subject.scrollPt).toBe(0);
    subject.advance(16);
    expect(subject.scrollPt).toBeGreaterThan(0);
    expect(subject.scrollPt).toBeLessThan(100 / subject.currentScale);
    runFor(subject, 16, 800);
    expect(subject.scrollPt).toBeCloseTo(100 / subject.currentScale, 6);

    const before = subject.scrollPt;
    subject.wheel(wheel(5000, 3.5));
    // No smoothing on top of the trackpad's own: it moved by exactly that, at once.
    expect(subject.scrollPt).toBeCloseTo(before + 3.5 / subject.currentScale, 9);
  });

  it('counts a steady scroll as speed, and a stop or a jump as none', () => {
    const subject = reader();
    subject.setMode('continuous');
    let now = 0;
    subject.advance(now);
    for (let frame = 0; frame < 20; frame++) {
      subject.scrollTo(subject.scrollPt + 40);
      now += 16;
      subject.advance(now);
    }
    // 40 points every 16 ms, through a column of 6 pages: 4700 points of them and 5 gaps of 12.
    const expected = (40 / 16) * 1000 * (6 / 4760);
    expect(subject.pagesPerSecond).toBeGreaterThan(expected * 0.9);
    expect(subject.pagesPerSecond).toBeLessThan(expected * 1.01);

    subject.scrollTo(subject.scrollPt + 2000);
    subject.advance((now += 16));
    expect(subject.pagesPerSecond).toBe(0);

    subject.scrollTo(subject.scrollPt - 40);
    subject.advance((now += 16));
    subject.advance((now += 16));
    expect(subject.pagesPerSecond).toBe(0);
  });

  it('turns one page per notch in paginated reading', () => {
    const subject = reader();
    subject.setAnimation(false);
    subject.wheel(wheel(0, 100));
    expect(subject.locator.page).toBe(1);
    subject.wheel(wheel(200, 100));
    expect(subject.locator.page).toBe(2);
  });
});

describe('physical page curl (Etapa 3B)', () => {
  it('exposes outer-margin curlZones (min(84px, 16%)), disables them on horizontal zoom pan, and mirrors in RTL', () => {
    const ltr = reader();
    const zones0 = ltr.curlZones()!;
    expect(zones0).not.toBeNull();
    // On page 0: backward is null, forward is on the right outer margin (`<= 84px`)
    expect(zones0.backward).toBeNull();
    expect(zones0.forward).not.toBeNull();
    const bandWidth = zones0.forward!.maxX - zones0.forward!.minX;
    expect(bandWidth).toBeLessThanOrEqual(84);
    expect(bandWidth).toBeGreaterThan(50);

    // Center of page (~72%) rejects `pointerCurlStart`
    expect(ltr.pointerCurlStart(500, 400, 0)).toBe(false);
    expect(ltr.activeCurl).toBeNull();

    // Zooming in with horizontal pan overflow disables `curlZones` so drag pans normally
    ltr.setZoom(2.5, 0, undefined, false);
    expect(ltr.canPanCurrentScreen()).toBe(true);
    expect(ltr.curlZones()).toBeNull();

    // RTL puts forward zone on the LEFT outer margin
    const rtl = reader({ direction: 'R2L' });
    const rtlZones = rtl.curlZones()!;
    expect(rtlZones.backward).toBeNull();
    expect(rtlZones.forward).not.toBeNull();
    expect(rtlZones.forward!.minX).toBeLessThan(350);
  });

  it('commits margin drag past 38% or flick without frame jump, and cancels cleanly on short drag or Escape', () => {
    const subject = reader();
    const forwardBand = subject.curlZones()!.forward!;
    const grabX = forwardBand.maxX - 12;
    const grabY = (forwardBand.minY + forwardBand.maxY) * 0.75;

    // 1. Short slow drag (< 38%) springs smoothly back to screen 0 without changing page
    expect(subject.pointerCurlStart(grabX, grabY, 0)).toBe(true);
    subject.pointerCurlMove(grabX - 60, grabY - 10, 40);
    const beforeShortRelease = subject.activeCurl!.geometry.target;
    subject.pointerCurlEnd(grabX - 60, grabY - 10, 120);
    // Zero frame jump at exact moment of release
    expect(subject.activeCurl!.geometry.target.x).toBeCloseTo(beforeShortRelease.x, 6);
    expect(subject.currentScreen).toBe(0);
    runFor(subject, 120, 900);
    expect(subject.activeCurl).toBeNull();
    expect(subject.currentScreen).toBe(0);

    // 2. Escape / cancel mid-drag returns to screen 0 even past 38%
    expect(subject.pointerCurlStart(grabX, grabY, 1200)).toBe(true);
    subject.pointerCurlMove(grabX - 420, grabY - 20, 1250);
    subject.advance(1266);
    expect(subject.activeCurl!.geometry.progress).toBeGreaterThan(0.38);
    subject.pointerCurlCancel(1270);
    expect(subject.currentScreen).toBe(0);
    runFor(subject, 1270, 900);
    expect(subject.activeCurl).toBeNull();
    expect(subject.currentScreen).toBe(0);

    // 3. Brisk flick within 60 ms commits to screen 1 and settles cleanly
    expect(subject.pointerCurlStart(grabX, grabY, 2400)).toBe(true);
    subject.pointerCurlMove(grabX - 45, grabY, 2420);
    subject.pointerCurlEnd(grabX - 110, grabY, 2450);
    expect(subject.currentScreen).toBe(1);
    expect(subject.activeCurl).not.toBeNull();
    runFor(subject, 2450, 900);
    expect(subject.activeCurl).toBeNull();
    expect(subject.isMoving()).toBe(false);
    expect(subject.locator.page).toBe(1);
  });

  it('runs ~440ms programmatic curl on keyboard turns and switches to fast-cut on rapid key repeat (> 3/s)', () => {
    const subject = reader();
    subject.key('ArrowRight', false, false, 100);
    expect(subject.activeCurl).not.toBeNull();
    expect(subject.activeCurl!.fromScreen).toBe(0);
    expect(subject.activeCurl!.toScreen).toBe(1);
    expect(subject.activeCurl!.geometry.radiusR).toBe(0);

    // Frames at 60 Hz: a frame more than 100 ms late is a stall that pauses the leaf, not motion.
    subject.advance(100);
    runFor(subject, 100, 220); // 220 ms elapsed (< 440 ms): still mid-curl
    expect(subject.activeCurl).not.toBeNull();
    expect(subject.activeCurl!.geometry.radiusR).toBeGreaterThan(0.05);

    runFor(subject, 320, 240); // 460 ms elapsed (>= 440 ms): settled cleanly
    expect(subject.activeCurl).toBeNull();
    expect(subject.isMoving()).toBe(false);

    // Rapid key repeat (> 3 turns within 1 second): finishes previous turn immediately and fast-cuts
    subject.key('ArrowRight', false, false, 600);
    subject.key('ArrowRight', false, false, 700);
    subject.key('ArrowRight', false, false, 800);
    expect(subject.currentScreen).toBe(4);
    expect(subject.activeCurl!.fromScreen).toBe(3);
    expect(subject.activeCurl!.toScreen).toBe(4);
    // Fast-cut completes within 150 ms instead of 440 ms
    runFor(subject, 800, 150);
    expect(subject.activeCurl).toBeNull();
    expect(subject.isMoving()).toBe(false);
  });

  it('eliminates initial grab jump via grabOffsetX and integrates smoothTarget (tau = 42ms) with C1 release', () => {
    const subject = reader();
    const forwardBand = subject.curlZones()!.forward!;
    // Click near the inner edge of the 84px margin band (well inboard of the physical page edge!)
    const startX = forwardBand.minX + 6;
    const startY = (forwardBand.minY + forwardBand.maxY) * 0.65;

    expect(subject.pointerCurlStart(startX, startY, 0)).toBe(true);
    const initial = subject.activeCurl!.geometry;
    expect(initial.target.x).toBeCloseTo(initial.grab.x, 6);
    expect(initial.target.y).toBeCloseTo(initial.grab.y, 6);
    expect(initial.radiusR).toBe(0);
    expect(initial.progress).toBe(0);

    // Zero movement at the start coordinate keeps 0 px jump even when time advances
    subject.pointerCurlMove(startX, startY, 16);
    expect(subject.activeCurl!.geometry.progress).toBe(0);
    expect(subject.activeCurl!.geometry.radiusR).toBe(0);

    // Sudden cursor step at t = 16ms: smoothTarget does not teleport; subsequent advance() frames
    // glide exponentially toward rawTarget even while the mouse stands completely still.
    subject.pointerCurlMove(startX - 180, startY - 24, 16);
    const pAtMove = subject.activeCurl!.geometry.progress;
    subject.advance(16);
    // An earlier VSync timestamp (`14 < 16`) must never double-integrate smoothTarget
    subject.advance(14);
    expect(subject.activeCurl!.geometry.progress).toBe(pAtMove);
    subject.advance(32);
    const pAfter1Frame = subject.activeCurl!.geometry.progress;
    subject.advance(64);
    const pAfter3Frames = subject.activeCurl!.geometry.progress;
    expect(pAfter1Frame).toBeGreaterThan(pAtMove);
    expect(pAfter3Frames).toBeGreaterThan(pAfter1Frame);
    expect(subject.isMoving()).toBe(true);

    // Release preserves exact C1 position continuity with zero target jump
    const targetBeforeEnd = { ...subject.activeCurl!.geometry.target };
    subject.pointerCurlEnd(startX - 180, startY - 24, 64);
    expect(subject.activeCurl!.geometry.target.x).toBeCloseTo(targetBeforeEnd.x, 6);
    expect(subject.activeCurl!.geometry.target.y).toBeCloseTo(targetBeforeEnd.y, 6);
  });

  it('accelerates exponentially on turnHoldStart (> 220ms), flies up to 2 overlapping leaves, and halts cleanly on turnHoldStop', () => {
    const subject = reader({ pageCount: 60 });
    let now = 0;
    subject.advance(now);

    // Short press (< 220ms) turns strictly 1 page and never enters riffle
    subject.turnHoldStart(1, now);
    expect(subject.currentScreen).toBe(1);
    for (let i = 0; i < 10; i++) {
      now += 16;
      subject.advance(now);
    }
    subject.turnHoldStop(now); // ~160ms < 220ms
    runFor(subject, now, 600);
    now += 600;
    expect(subject.currentScreen).toBe(1);

    // Sustained hold (> 220ms) accelerates exponentially and promotes leaf #1 to overlayCurl (2 leaves)
    const holdStart = now;
    subject.turnHoldStart(1, holdStart);
    expect(subject.currentScreen).toBe(2);

    let sawTwoLeaves = false;
    let maxLeaves = 0;
    const screensAt500ms: number[] = [];
    while (now - holdStart < 1500) {
      now += 16;
      subject.advance(now);
      const count = subject.activeCurls.length;
      maxLeaves = Math.max(maxLeaves, count);
      if (count === 2) {
        sawTwoLeaves = true;
        // Older upper leaf (index 0) is strictly further along than newer base leaf (index 1)
        expect(subject.activeCurls[0].geometry.progress).toBeGreaterThanOrEqual(0.5);
        expect(subject.activeCurls[0].geometry.progress).toBeGreaterThan(
          subject.activeCurls[1].geometry.progress,
        );
        expect(subject.activeCurls[0].toScreen).toBe(subject.activeCurls[1].fromScreen);
      }
      if (Math.abs(now - holdStart - 600) <= 8) {
        screensAt500ms.push(subject.currentScreen);
      }
    }

    expect(sawTwoLeaves).toBe(true);
    expect(maxLeaves).toBe(2);
    // Exponential acceleration: far more pages turned in the second half of the hold than the first
    const earlyDelta = (screensAt500ms[0] ?? 3) - 2;
    const lateDelta = subject.currentScreen - (screensAt500ms[0] ?? 3);
    expect(lateDelta).toBeGreaterThan(earlyDelta * 2);

    // turnHoldStop immediately halts further page advances and cushions in-flight leaves to rest
    const screenAtStop = subject.currentScreen;
    subject.turnHoldStop(now);
    expect(subject.hasPendingRiffle()).toBe(false);
    runFor(subject, now, 600);
    now += 600;
    expect(subject.currentScreen).toBe(screenAtStop);
    expect(subject.activeCurls).toHaveLength(0);
    expect(subject.isMoving()).toBe(false);

    // Reduced motion / 'none' mode under turnHoldStart advances without any leaf animation
    subject.setReducedMotion(true);
    subject.turnHoldStart(1, now);
    expect(subject.activeCurls).toHaveLength(0);
    now = runFor(subject, now, 550);
    expect(subject.activeCurls).toHaveLength(0);
    const stoppedReducedScreen = subject.currentScreen;
    subject.turnHoldStop(now);
    runFor(subject, now, 200);
    expect(subject.currentScreen).toBe(stoppedReducedScreen);
  });

  it('accelerates paginated mouse wheel bursts exponentially with 2-leaf flight while keeping Ctrl+Wheel zoom and zoomed pan intact', () => {
    const subject = reader({ pageCount: 50 });
    let now = 0;
    subject.advance(now);

    // Rapid burst of 6 mouse wheel notches 35ms apart builds exponential momentum + 2-leaf flight
    for (let i = 0; i < 6; i++) {
      subject.wheel(wheel(now, 120));
      now += 35;
      subject.advance(now);
    }
    let sawTwoWheelLeaves = subject.activeCurls.length === 2;
    for (let step = 0; step < 180 && subject.isMoving(); step++) {
      now += 16;
      subject.advance(now);
      if (subject.activeCurls.length === 2) {
        sawTwoWheelLeaves = true;
      }
      expect(subject.activeCurls.length).toBeLessThanOrEqual(2);
    }
    expect(sawTwoWheelLeaves).toBe(true);
    expect(subject.currentScreen).toBeGreaterThan(6);
    expect(subject.activeCurls).toHaveLength(0);
    expect(subject.isMoving()).toBe(false);

    // Invariant: Ctrl + Wheel zooms and zoomed wheel pans without entering exponential wheel riffle
    const pageBeforeZoom = subject.currentScreen;
    subject.wheel(wheel(now + 500, -300, { ctrlKey: true }));
    runFor(subject, now + 500, 400);
    expect(subject.zoomFactor).toBeGreaterThan(1.2);
    expect(subject.canPanCurrentScreen()).toBe(true);
    subject.wheel(wheel(now + 1000, 80));
    expect(subject.currentScreen).toBe(pageBeforeZoom);
    expect(subject.hasPendingRiffle()).toBe(false);
  });
});

/**
 * Regression: the first page turn after the reader sat still on a page skipped its animation. The
 * compositor parks its frame loop once nothing has moved for a while, so the next frame came
 * seconds after the last one and `advance` handed that whole pause to the turn the key had just
 * started as one step: the curl leaf's `elapsedMs` passed its duration and the slide's spring
 * settled, both in the very first frame. Every turn made while the loop still ran looked fine.
 */
describe('the first turn after reading a page for a while', () => {
  type Style = 'curl' | 'slide';
  type Trigger = 'key' | 'wheel';

  /** One screen along the strip: the 1000 px view plus the 16 px margin between screens. */
  const STRIDE = 1016;
  const LAST_RENDER_AT = 1000;

  function resting(style: Style): Reader {
    const subject = reader();
    subject.setPageTurnStyle(style);
    subject.goToPage(2);
    return subject;
  }

  function trigger(subject: Reader, how: Trigger, step: 1 | -1, at: number): void {
    if (how === 'key') {
      subject.key(step > 0 ? 'ArrowRight' : 'ArrowLeft', false, false, at);
    } else {
      subject.wheel(wheel(at, step * 120));
    }
  }

  /** How far along the turn is as drawn: the leaf's progress for a curl, the strip's share of the
   * way for a slide; 1 once it has landed. */
  function drawnProgress(subject: Reader, style: Style, from: number, to: number): number {
    if (style === 'curl') {
      const curl = subject.activeCurl;
      return curl === null ? 1 : curl.geometry.progress;
    }
    return (subject.stripPosition - from) / (to - from);
  }

  interface Played {
    progress: number[];
    landedAt: number;
  }

  /**
   * Runs the frames the worker would after waking: `firstFrameAt`, then the given late frames (a
   * frame held up by page buffers being allocated again), then one every 16 ms until all is still.
   */
  function play(
    subject: Reader,
    style: Style,
    from: number,
    to: number,
    firstFrameAt: number,
    lateGapsMs: number[] = [],
  ): Played {
    const progress: number[] = [];
    let now = firstFrameAt;
    for (let frame = 0; frame < 400; frame++) {
      const moving = subject.advance(now);
      progress.push(drawnProgress(subject, style, from, to));
      if (!moving) {
        return { progress, landedAt: now };
      }
      now += lateGapsMs[frame] ?? 16;
    }
    throw new Error('the turn never landed');
  }

  function expectAnimatedFromItsStart(played: Played, style: Style): void {
    const { progress } = played;
    // The first frame after waking draws the turn at its very start, never landed.
    expect(progress[0]).toBeGreaterThanOrEqual(0);
    expect(progress[0]).toBeLessThan(0.15);
    // Many smooth frames in between, always onward, none of them a leap.
    const between = progress.filter((p) => p > 0 && p < 1);
    expect(between.length).toBeGreaterThanOrEqual(style === 'curl' ? 15 : 20);
    for (let at = 1; at < progress.length; at++) {
      expect(progress[at]).toBeGreaterThanOrEqual(progress[at - 1] - 1e-9);
    }
    expect(progress.at(-1)).toBe(1);
  }

  for (const style of ['curl', 'slide'] as const) {
    for (const how of ['key', 'wheel'] as const) {
      for (const step of [1, -1] as const) {
        const label = `${style} · ${how} · ${step > 0 ? 'next' : 'previous'} page`;

        it(`animates from its start after 10 s idle (${label})`, () => {
          const subject = resting(style);
          // The last frame before the pause; then the worker parks its loop for 10 seconds.
          subject.advance(LAST_RENDER_AT);
          subject.parkClock();
          const inputAt = LAST_RENDER_AT + 10_000;
          const from = subject.stripPosition;
          const to = (subject.currentScreen + step) * STRIDE;

          trigger(subject, how, step, inputAt);
          expect(subject.currentScreen).toBe(2 + step);
          const played = play(subject, style, from, to, inputAt + 16);

          expectAnimatedFromItsStart(played, style);
          const tookMs = played.landedAt - inputAt;
          if (style === 'curl') {
            // A programmatic leaf lasts `clamp(440 ms × wind variant, 360, 452)`: all of it shows.
            expect(tookMs).toBeGreaterThanOrEqual(360 - 16);
            expect(tookMs).toBeLessThanOrEqual(452 + 16);
          } else {
            // The spring's own curve: about half a second from a whole screen away to rest.
            expect(tookMs).toBeGreaterThan(300);
            expect(tookMs).toBeLessThan(900);
          }
          expect(subject.stripPosition).toBe(to);
          expect(subject.isMoving()).toBe(false);
        });

        it(`animates from its start after 3 s idle and a late, reallocating first frame (${label})`, () => {
          const subject = resting(style);
          subject.advance(LAST_RENDER_AT);
          subject.parkClock();
          // Long enough for the 2-second idle timer to have freed the page buffers, so the first
          // curl frame has to allocate and capture them again before anything else is drawn.
          const inputAt = LAST_RENDER_AT + 3000;
          const from = subject.stripPosition;
          const to = (subject.currentScreen + step) * STRIDE;

          trigger(subject, how, step, inputAt);
          // The first frame comes 120 ms after the input, and the capture makes the next one 90 ms late.
          const played = play(subject, style, from, to, inputAt + 120, [90]);

          expectAnimatedFromItsStart(played, style);
          // The 90 ms hitch moves the turn on by one capped step (50 ms), not by the whole hitch.
          expect(played.progress[1]).toBeLessThan(0.45);
          expect(subject.stripPosition).toBe(to);
        });
      }
    }
  }

  it('starts a turn made while the loop still runs from its start too, the same as after a pause', () => {
    for (const style of ['curl', 'slide'] as const) {
      const subject = resting(style);
      const from = subject.stripPosition;
      subject.advance(LAST_RENDER_AT);
      // Within the 400 ms the worker keeps drawing after the last motion.
      subject.advance(LAST_RENDER_AT + 16);
      subject.key('ArrowRight', false, false, LAST_RENDER_AT + 20);
      const played = play(subject, style, from, from + STRIDE, LAST_RENDER_AT + 32);
      expectAnimatedFromItsStart(played, style);
    }
  });

  it('resumes a turn the loop stopped mid-way where it was, without skipping ahead', () => {
    const subject = resting('slide');
    const from = subject.stripPosition;
    subject.key('ArrowRight', false, false, 0);
    let now = runFor(subject, 0, 48);
    const before = drawnProgress(subject, 'slide', from, from + STRIDE);
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(0.5);
    // The loop stops (a lost GPU context) and only comes back 5 seconds later.
    subject.parkClock();
    now += 5000;
    subject.advance(now);
    const after = drawnProgress(subject, 'slide', from, from + STRIDE);
    expect(after).toBeGreaterThan(before);
    expect(after - before).toBeLessThan(0.15);
    expect(subject.isMoving()).toBe(true);
  });

  it('smooths the first mouse wheel of continuous reading after a pause instead of jumping', () => {
    const subject = reader();
    subject.setMode('continuous');
    subject.advance(LAST_RENDER_AT);
    subject.parkClock();
    subject.wheel(wheel(LAST_RENDER_AT + 10_000, 100));
    subject.advance(LAST_RENDER_AT + 10_016);
    const target = 100 / subject.currentScale;
    expect(subject.scrollPt).toBeGreaterThan(0);
    expect(subject.scrollPt).toBeLessThan(target * 0.5);
    runFor(subject, LAST_RENDER_AT + 10_016, 800);
    expect(subject.scrollPt).toBeCloseTo(target, 6);
  });

  it("still swaps at once after a pause with the 'none' style or under reduced motion", () => {
    const none = resting('curl');
    none.setPageTurnStyle('none');
    const reduced = resting('curl');
    reduced.setReducedMotion(true);
    for (const subject of [none, reduced]) {
      subject.advance(LAST_RENDER_AT);
      subject.parkClock();
      subject.key('ArrowRight', false, false, LAST_RENDER_AT + 10_000);
      // Already there before any frame, with nothing left to move.
      expect(shown(subject).map((page) => page.page)).toEqual([3]);
      expect(subject.activeCurl).toBeNull();
      expect(subject.isMoving()).toBe(false);
      subject.wheel(wheel(LAST_RENDER_AT + 10_300, -120));
      expect(shown(subject).map((page) => page.page)).toEqual([2]);
      subject.advance(LAST_RENDER_AT + 10_316);
      expect(subject.isMoving()).toBe(false);
      expect(subject.stripPosition).toBe(2 * STRIDE);
    }
  });
});
