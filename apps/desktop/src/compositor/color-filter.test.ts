import { describe, expect, it } from 'vitest';

import { PALETTE, paintOf } from './annotator';
import {
  applyPageColorFilterCpu,
  compositeMarkPixelCpu,
  deriveBackdropColor,
  deriveFilteredPaperColor,
  oklabToSrgb,
  PAGE_COLOR_FILTER_GLSL,
  type RgbTuple,
  srgbChannelToLinear,
  srgbToOklab,
} from './color-filter';
import { CURL_FRAGMENT_SHADER, CURL_VERTEX_SHADER } from './curl-shader';

function relativeLuminance(srgb: RgbTuple): number {
  return (
    0.2126 * srgbChannelToLinear(srgb[0]) +
    0.7152 * srgbChannelToLinear(srgb[1]) +
    0.0722 * srgbChannelToLinear(srgb[2])
  );
}

function wcagContrast(a: RgbTuple, b: RgbTuple): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function wrappedDeltaHue(radA: number, radB: number): number {
  let d = radA - radB;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

describe('OKLab perceptual reading color filters (Block 4B-1)', () => {
  it('round-trips sRGB -> OKLab -> sRGB with max channel error < 1e-4 across primary, neutral, and saturated colors', () => {
    const samples: readonly { name: string; rgb: RgbTuple }[] = [
      { name: 'black', rgb: [0, 0, 0] },
      { name: 'dark-gray', rgb: [0.12, 0.12, 0.12] },
      { name: 'mid-gray', rgb: [0.5, 0.5, 0.5] },
      { name: 'light-gray', rgb: [0.88, 0.88, 0.88] },
      { name: 'white', rgb: [1, 1, 1] },
      { name: 'primary-red', rgb: [1, 0, 0] },
      { name: 'primary-green', rgb: [0, 1, 0] },
      { name: 'primary-blue', rgb: [0, 0, 1] },
      { name: 'cyan', rgb: [0, 1, 1] },
      { name: 'magenta', rgb: [1, 0, 1] },
      { name: 'yellow', rgb: [1, 1, 0] },
      { name: 'ochre', rgb: [0.8, 0.54, 0.14] },
      { name: 'crimson', rgb: [0.84, 0.11, 0.22] },
      { name: 'emerald', rgb: [0.09, 0.66, 0.34] },
      { name: 'cobalt', rgb: [0.14, 0.34, 0.86] },
      { name: 'parchment', rgb: [244 / 255, 236 / 255, 216 / 255] },
      { name: 'charcoal', rgb: [22 / 255, 23 / 255, 25 / 255] },
    ];

    for (const { name, rgb } of samples) {
      const lab = srgbToOklab(rgb);
      const back = oklabToSrgb(lab);
      const err = Math.max(
        Math.abs(back[0] - rgb[0]),
        Math.abs(back[1] - rgb[1]),
        Math.abs(back[2] - rgb[2]),
      );
      expect(err, `${name} round-trip error`).toBeLessThan(1e-4);
    }
  });

  it('preserves exact bit-for-bit identity when pageColorFilter == "none", pageContrast == 1.0, scanGamma == 1.0', () => {
    const testPixels: readonly RgbTuple[] = [
      [0, 0, 0],
      [1, 1, 1],
      [0.1234567, 0.654321, 0.9876543],
      [22 / 255, 137 / 255, 241 / 255],
    ];
    for (const px of testPixels) {
      const out = applyPageColorFilterCpu(px, {
        pageColorFilter: 'none',
        pageContrast: 1.0,
        scanGamma: 1.0,
      });
      expect(out[0]).toBe(px[0]);
      expect(out[1]).toBe(px[1]);
      expect(out[2]).toBe(px[2]);
    }
  });

  it('applies scanGamma and pageContrast in linear luminance space before mode remapping without clipping clean paper', () => {
    const cleanWhite = applyPageColorFilterCpu([1, 1, 1], {
      pageColorFilter: 'none',
      pageContrast: 1.0,
      scanGamma: 1.5,
    });
    expect(cleanWhite[0]).toBeCloseTo(1, 5);
    expect(cleanWhite[1]).toBeCloseTo(1, 5);
    expect(cleanWhite[2]).toBeCloseTo(1, 5);

    // Faded gray scan ink (#787878) darkens crisply when scanGamma > 1.0 and pageContrast > 1.0
    const fadedInk: RgbTuple = [0.47, 0.47, 0.47];
    const gammaDarkened = applyPageColorFilterCpu(fadedInk, {
      pageColorFilter: 'none',
      pageContrast: 1.0,
      scanGamma: 1.45,
    });
    expect(gammaDarkened[0]).toBeLessThan(fadedInk[0] - 0.06);

    const contrastBoosted = applyPageColorFilterCpu(fadedInk, {
      pageColorFilter: 'none',
      pageContrast: 1.5,
      scanGamma: 1.0,
    });
    expect(contrastBoosted[0]).toBeLessThan(fadedInk[0] - 0.08);

    // Dingy gray scan background (#DCDCDC, linear Y ~ 0.72 > 0.5) cleans up toward white under contrast > 1.0
    const dingyPaper: RgbTuple = [0.86, 0.86, 0.86];
    const cleanedPaper = applyPageColorFilterCpu(dingyPaper, {
      pageColorFilter: 'none',
      pageContrast: 1.45,
      scanGamma: 1.0,
    });
    expect(cleanedPaper[0]).toBeGreaterThan(dingyPaper[0] + 0.03);
  });

  it('inverts perceptual lightness monotonically in Dark Mode (#FFFFFF -> ~#161719 charcoal, #000000 -> ~#E4E0D8 warm off-white)', () => {
    const darkSettings = {
      pageColorFilter: 'dark' as const,
      pageContrast: 1.0,
      scanGamma: 1.0,
    };
    const darkPaper = applyPageColorFilterCpu([1, 1, 1], darkSettings);
    const darkInk = applyPageColorFilterCpu([0, 0, 0], darkSettings);

    // White paper -> #161719 (22/255, 23/255, 25/255), avoiding pure #000000 halation
    expect(darkPaper[0]).toBeCloseTo(22 / 255, 3);
    expect(darkPaper[1]).toBeCloseTo(23 / 255, 3);
    expect(darkPaper[2]).toBeCloseTo(25 / 255, 3);
    expect(Math.min(...darkPaper)).toBeGreaterThan(0.05);

    // Black ink -> #E4E0D8 (228/255, 224/255, 216/255), avoiding pure #FFFFFF glare
    expect(darkInk[0]).toBeCloseTo(228 / 255, 3);
    expect(darkInk[1]).toBeCloseTo(224 / 255, 3);
    expect(darkInk[2]).toBeCloseTo(216 / 255, 3);
    expect(Math.max(...darkInk)).toBeLessThan(0.95);
    expect(wcagContrast(darkInk, darkPaper)).toBeGreaterThan(12);

    // Strictly monotonic lightness inversion across all 256 grayscale steps
    let prevL = Number.POSITIVE_INFINITY;
    for (let step = 0; step <= 255; step++) {
      const v = step / 255;
      const filtered = applyPageColorFilterCpu([v, v, v], darkSettings);
      const [L] = srgbToOklab(filtered);
      expect(L).toBeLessThan(prevL);
      prevL = L;
    }

    // Backdrop is synchronized darker than #161719 charcoal paper so page boundaries stay crisp
    const darkBackdrop = deriveBackdropColor('dark');
    expect(relativeLuminance(darkBackdrop)).toBeLessThan(relativeLuminance(darkPaper));
    expect(deriveFilteredPaperColor(darkSettings)).toEqual(darkPaper);
  });

  it('remaps paper to warm parchment (#F4ECD8) and ink to warm charcoal-brown (#2B241B) monotonically in Sepia Mode', () => {
    const sepiaSettings = {
      pageColorFilter: 'sepia' as const,
      pageContrast: 1.0,
      scanGamma: 1.0,
    };
    const sepiaPaper = applyPageColorFilterCpu([1, 1, 1], sepiaSettings);
    const sepiaInk = applyPageColorFilterCpu([0, 0, 0], sepiaSettings);

    expect(sepiaPaper[0]).toBeCloseTo(244 / 255, 3);
    expect(sepiaPaper[1]).toBeCloseTo(236 / 255, 3);
    expect(sepiaPaper[2]).toBeCloseTo(216 / 255, 3);
    // Substantial blue-light reduction on paper
    expect(sepiaPaper[2]).toBeLessThan(sepiaPaper[0] - 0.1);

    expect(sepiaInk[0]).toBeCloseTo(43 / 255, 3);
    expect(sepiaInk[1]).toBeCloseTo(36 / 255, 3);
    expect(sepiaInk[2]).toBeCloseTo(27 / 255, 3);
    expect(wcagContrast(sepiaInk, sepiaPaper)).toBeGreaterThan(12);

    let prevL = Number.NEGATIVE_INFINITY;
    for (let step = 0; step <= 255; step++) {
      const v = step / 255;
      const filtered = applyPageColorFilterCpu([v, v, v], sepiaSettings);
      const [L] = srgbToOklab(filtered);
      expect(L).toBeGreaterThan(prevL);
      prevL = L;
    }
  });

  it('preserves constant OKLab hue angle (|deltaHue| < 1e-3) without gamut clipping for saturated red, green, blue, and ochre plates in Dark and Sepia modes', () => {
    const plateColors: readonly { name: string; rgb: RgbTuple }[] = [
      { name: 'saturated-red', rgb: [0.9, 0.14, 0.14] },
      { name: 'saturated-green', rgb: [0.12, 0.72, 0.24] },
      { name: 'saturated-blue', rgb: [0.14, 0.32, 0.92] },
      { name: 'saturated-ochre', rgb: [0.82, 0.55, 0.14] },
    ];

    for (const mode of ['dark', 'sepia'] as const) {
      for (const { name, rgb } of plateColors) {
        const [, aIn, bIn] = srgbToOklab(rgb);
        const hueIn = Math.atan2(bIn, aIn);
        expect(Math.hypot(aIn, bIn)).toBeGreaterThan(0.08);

        const out = applyPageColorFilterCpu(rgb, {
          pageColorFilter: mode,
          pageContrast: 1.0,
          scanGamma: 1.0,
        });
        for (const ch of out) {
          expect(ch).toBeGreaterThanOrEqual(0);
          expect(ch).toBeLessThanOrEqual(1);
        }

        const [, aOut, bOut] = srgbToOklab(out);
        expect(Math.hypot(aOut, bOut), `${mode}:${name} retains chroma`).toBeGreaterThan(0.04);
        const hueOut = Math.atan2(bOut, aOut);
        expect(
          wrappedDeltaHue(hueIn, hueOut),
          `${mode}:${name} |deltaHue|`,
        ).toBeLessThan(1e-3);
      }
    }
  });

  it('calibrates Dark Mode highlights and underlines so highlights stay vivid and preserve >= 4.5:1 WCAG AA text contrast', () => {
    const darkSettings = { pageColorFilter: 'dark' as const, pageContrast: 1, scanGamma: 1 };
    const darkPaper = applyPageColorFilterCpu([1, 1, 1], darkSettings);
    const darkInk = applyPageColorFilterCpu([0, 0, 0], darkSettings);

    // Copy quad is exact identity in every mode
    for (const mode of ['none', 'dark', 'sepia'] as const) {
      expect(compositeMarkPixelCpu(darkInk, darkPaper, [1, 1, 1], [0, 0, 0], mode)).toEqual(
        darkInk,
      );
    }

    // Every palette highlight color in Dark Mode stays vivid over charcoal paper while keeping >= 4.5:1 text contrast
    for (const colorName of Object.keys(PALETTE)) {
      const { fill } = paintOf(colorName);
      const fillDark: RgbTuple = [fill[0] * 0.55, fill[1] * 0.55, fill[2] * 0.55];
      const highlightedPaper = compositeMarkPixelCpu(darkPaper, darkPaper, fill, fillDark, 'dark');
      const highlightedInk = compositeMarkPixelCpu(darkInk, darkPaper, fill, fillDark, 'dark');

      const ratio = wcagContrast(highlightedInk, highlightedPaper);
      expect(ratio, `${colorName} dark highlight text contrast`).toBeGreaterThanOrEqual(4.5);

      // Highlight is visibly distinct from unmarked dark charcoal paper
      const deltaFromPaper = Math.hypot(
        highlightedPaper[0] - darkPaper[0],
        highlightedPaper[1] - darkPaper[1],
        highlightedPaper[2] - darkPaper[2],
      );
      expect(deltaFromPaper, `${colorName} dark highlight visibility`).toBeGreaterThan(0.18);
    }

    // Underlines (`v_dark = fill > v_light = ink`) render with crisp bright chroma on dark paper
    const { fill: blueFill, ink: blueInk } = paintOf('blue');
    const darkUnderline = compositeMarkPixelCpu(darkPaper, darkPaper, blueInk, blueFill, 'dark');
    expect(wcagContrast(darkUnderline, darkPaper)).toBeGreaterThan(4.5);
  });

  it('keeps GLSL #version 300 es color-filter and curl shaders structurally sound with balanced braces', () => {
    for (const [label, glsl] of [
      ['PAGE_COLOR_FILTER_GLSL', PAGE_COLOR_FILTER_GLSL],
      ['CURL_VERTEX_SHADER', CURL_VERTEX_SHADER],
      ['CURL_FRAGMENT_SHADER', CURL_FRAGMENT_SHADER],
    ] as const) {
      let depth = 0;
      for (const ch of glsl) {
        if (ch === '{') depth++;
        if (ch === '}') depth--;
        expect(depth, `${label} brace balance`).toBeGreaterThanOrEqual(0);
      }
      expect(depth, `${label} final brace depth`).toBe(0);
    }
    expect(CURL_FRAGMENT_SHADER).toContain('#version 300 es');
    expect(PAGE_COLOR_FILTER_GLSL).toContain('vec3 applyPageColorFilter(');
    expect(PAGE_COLOR_FILTER_GLSL).toContain('vec3 softClampOklab(');
  });
});
