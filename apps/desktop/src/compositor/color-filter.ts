/**
 * Perceptual reading-surface color filter in Björn Ottosson's OKLab color space, shared between:
 * 1. Inline WebGL2 (`#version 300 es`) tile & FBO fragment shaders (`PAGE_COLOR_FILTER_GLSL`), and
 * 2. Pure TypeScript CPU reference functions for `paperColor` / `backdropColor` synchronization
 *    and deterministic unit testing (`sRGB <-> Linear RGB <-> OKLab`, scan gamma & contrast,
 *    perceptual Dark Mode with hue-preserving soft gamut clamping, and Warm Archival Sepia).
 */

import {
  DEFAULT_PAGE_COLOR_SETTINGS,
  normalizePageColorSettings,
  type PageColorFilter,
  type PageColorSettings,
} from '../protocol';

export type RgbTuple = readonly [number, number, number];

export type ColorFilterUniform = 0 | 1 | 2;

export function pageColorFilterToUniform(filter: PageColorFilter): ColorFilterUniform {
  switch (filter) {
    case 'dark':
      return 1;
    case 'sepia':
      return 2;
    default:
      return 0;
  }
}

export function isIdentityColorSettings(settings: PageColorSettings): boolean {
  return (
    settings.pageColorFilter === 'none' &&
    Math.abs(settings.pageContrast - 1.0) < 1e-5 &&
    Math.abs(settings.scanGamma - 1.0) < 1e-5
  );
}

// Target paper & ink anchor tones in OKLab (derived from exact sRGB anchors):
// - Dark paper  `#161719` -> sRGB (22/255, 23/255, 25/255)
// - Dark ink    `#E4E0D8` -> sRGB (228/255, 224/255, 216/255)
// - Sepia paper `#F4ECD8` -> sRGB (244/255, 236/255, 216/255)
// - Sepia ink   `#2B241B` -> sRGB (43/255, 36/255, 27/255)
const DARK_PAPER_LAB: RgbTuple = [0.2043780388, -0.0004065159, -0.0042380501];
const DARK_INK_LAB: RgbTuple = [0.9075091952, 0.0010539072, 0.0115794102];
const SEPIA_PAPER_LAB: RgbTuple = [0.9440421562, 0.000557948, 0.0277920745];
const SEPIA_INK_LAB: RgbTuple = [0.2652831185, 0.0053151042, 0.0183892389];

const GAMUT_KNEE = 0.8;

/** Backdrop colors surrounding the page so margins/gutters never clash or leak bright seams. */
export const BACKDROP_COLORS: Record<PageColorFilter, RgbTuple> = {
  none: [0.165, 0.165, 0.173], // #2a2a2c
  dark: [0.043, 0.047, 0.051], // #0b0c0d (deeper than #161719 dark paper)
  sepia: [0.145, 0.133, 0.118], // #25221e (warm umber-slate)
};

export const BACKDROP_CSS_COLORS: Record<PageColorFilter, string> = {
  none: '#2a2a2c',
  dark: '#0b0c0d',
  sepia: '#25221e',
};

function clamp01(x: number): number {
  return x <= 0 ? 0 : x >= 1 ? 1 : x;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Exact IEC 61966-2-1 sRGB (`[0..1]`) -> Linear sRGB (`[0..1]`) transfer function. */
export function srgbChannelToLinear(c: number): number {
  const v = clamp01(c);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** Exact IEC 61966-2-1 Linear sRGB (`[0..1]`) -> sRGB (`[0..1]`) transfer function. */
export function linearChannelToSrgb(c: number): number {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1.0 / 2.4) - 0.055;
}

export function srgbToLinearRgb(srgb: RgbTuple): [number, number, number] {
  return [
    srgbChannelToLinear(srgb[0]),
    srgbChannelToLinear(srgb[1]),
    srgbChannelToLinear(srgb[2]),
  ];
}

export function linearRgbToSrgb(lin: RgbTuple): [number, number, number] {
  return [
    linearChannelToSrgb(lin[0]),
    linearChannelToSrgb(lin[1]),
    linearChannelToSrgb(lin[2]),
  ];
}

/** Björn Ottosson's exact Linear sRGB -> OKLab `(L, a, b)` transform. */
export function linearRgbToOklab(lin: RgbTuple): [number, number, number] {
  const [r, g, b] = lin;
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = l <= 0 ? 0 : Math.cbrt(l);
  const m_ = m <= 0 ? 0 : Math.cbrt(m);
  const s_ = s <= 0 ? 0 : Math.cbrt(s);

  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}

/** Björn Ottosson's exact OKLab `(L, a, b)` -> Linear sRGB transform (unclamped). */
export function oklabToLinearRgb(lab: RgbTuple): [number, number, number] {
  const [L, a, b] = lab;
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function srgbToOklab(srgb: RgbTuple): [number, number, number] {
  return linearRgbToOklab(srgbToLinearRgb(srgb));
}

export function oklabToSrgb(lab: RgbTuple): [number, number, number] {
  const lin = oklabToLinearRgb(lab);
  return linearRgbToSrgb([clamp01(lin[0]), clamp01(lin[1]), clamp01(lin[2])]);
}

function oklabRayInGamut(L: number, kl: number, km: number, ks: number, c: number): boolean {
  const l_ = L + c * kl;
  const m_ = L + c * km;
  const s_ = L + c * ks;
  if (l_ < 0 || m_ < 0 || s_ < 0) {
    return false;
  }
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const b = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return (
    r >= -1e-6 &&
    r <= 1 + 1e-6 &&
    g >= -1e-6 &&
    g <= 1 + 1e-6 &&
    b >= -1e-6 &&
    b <= 1 + 1e-6
  );
}

/**
 * Hue-preserving C1-smooth OKLab gamut compression onto the sRGB `[0, 1]^3` cube.
 * Preserves `atan2(b, a)` identically (`deltaHue === 0`) while smoothly attenuating chroma above
 * `0.80 * C_max(L, hue)` so inverted/warmed plate colors never suffer per-channel RGB clipping.
 */
export function softClampOklab(lab: RgbTuple): [number, number, number] {
  const L = clamp01(lab[0]);
  if (L <= 1e-5) {
    return [0, 0, 0];
  }
  if (L >= 1 - 1e-5) {
    return [1, 0, 0];
  }
  const [, a, b] = lab;
  const C = Math.hypot(a, b);
  if (C <= 1e-6) {
    return [L, 0, 0];
  }
  const ua = a / C;
  const ub = b / C;
  const kl = 0.3963377774 * ua + 0.2158037573 * ub;
  const km = -0.1055613458 * ua - 0.0638541728 * ub;
  const ks = -0.0894841775 * ua - 1.291485548 * ub;

  let lo = 0;
  let hi = 0.36;
  for (let i = 0; i < 12; i++) {
    const mid = 0.5 * (lo + hi);
    if (oklabRayInGamut(L, kl, km, ks, mid)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const cMax = lo;
  if (cMax <= 1e-6) {
    return [L, 0, 0];
  }
  const t = C / cMax;
  const f =
    t <= GAMUT_KNEE
      ? t
      : GAMUT_KNEE + ((1 - GAMUT_KNEE) * (t - GAMUT_KNEE)) / (1 - GAMUT_KNEE + (t - GAMUT_KNEE));
  const cOut = f * cMax;
  return [L, ua * cOut, ub * cOut];
}

/**
 * Exact CPU mirror of `applyPageColorFilter` in `PAGE_COLOR_FILTER_GLSL`.
 * Maps an input `sRGB` `[0..1]` pixel through scan gamma, midpoint luminance contrast, and the
 * active color mode (`none`, `dark`, `sepia`).
 */
export function applyPageColorFilterCpu(
  srgb: RgbTuple,
  rawSettings: PageColorSettings = DEFAULT_PAGE_COLOR_SETTINGS,
): [number, number, number] {
  const settings = normalizePageColorSettings(rawSettings);
  if (isIdentityColorSettings(settings)) {
    return [srgb[0], srgb[1], srgb[2]];
  }

  const lin = srgbToLinearRgb(srgb);
  let [L, a, b] = linearRgbToOklab(lin);

  if (
    Math.abs(settings.scanGamma - 1.0) >= 1e-5 ||
    Math.abs(settings.pageContrast - 1.0) >= 1e-5
  ) {
    const y = clamp01(0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]);
    const yg = y <= 0 ? 0 : y ** settings.scanGamma;
    const yc = clamp01(0.5 + (yg - 0.5) * settings.pageContrast);
    L = y > 1e-6 ? clamp01(L * Math.cbrt(yc / y)) : Math.cbrt(yc);
  }

  const C = Math.hypot(a, b);
  const neutralWeight = 1.0 - smoothstep(0.008, 0.045, C);

  if (settings.pageColorFilter === 'dark') {
    const invT = 1.0 - L;
    const lInv = mix(DARK_PAPER_LAB[0], DARK_INK_LAB[0], invT);
    const tintA = mix(DARK_PAPER_LAB[1], DARK_INK_LAB[1], invT);
    const tintB = mix(DARK_PAPER_LAB[2], DARK_INK_LAB[2], invT);
    L = lInv;
    a = a + neutralWeight * tintA;
    b = b + neutralWeight * tintB;
  } else if (settings.pageColorFilter === 'sepia') {
    const lSepia = mix(SEPIA_INK_LAB[0], SEPIA_PAPER_LAB[0], L);
    const tintA = mix(SEPIA_INK_LAB[1], SEPIA_PAPER_LAB[1], L);
    const tintB = mix(SEPIA_INK_LAB[2], SEPIA_PAPER_LAB[2], L);
    const chromaScale = mix(0.94, 1.0, neutralWeight);
    L = lSepia;
    a = a * chromaScale + neutralWeight * tintA;
    b = b * chromaScale + neutralWeight * tintB;
  }

  const clampedLab = softClampOklab([L, a, b]);
  return oklabToSrgb(clampedLab);
}

/** Filtered sRGB `[0..1]` paper color of pure white `[1, 1, 1]` under `settings`. */
export function deriveFilteredPaperColor(
  settings: PageColorSettings = DEFAULT_PAGE_COLOR_SETTINGS,
): [number, number, number] {
  return applyPageColorFilterCpu([1, 1, 1], settings);
}

/** Backdrop clear/gutter color synchronized with `filter` so zero white seams leak. */
export function deriveBackdropColor(filter: PageColorFilter): [number, number, number] {
  const c = BACKDROP_COLORS[filter];
  return [c[0], c[1], c[2]];
}

/** CSS hex backdrop color synchronized with `filter` for `.reader-surface` / `.reader-loading`. */
export function deriveBackdropCssColor(filter: PageColorFilter): string {
  return BACKDROP_CSS_COLORS[filter];
}

/** Compact deterministic cache key segment for `PageFboPool` invalidation. */
export function formatColorSettingsKey(settings: PageColorSettings): string {
  const s = normalizePageColorSettings(settings);
  return `${s.pageColorFilter}:${Math.round(s.pageContrast * 1000)}:${Math.round(s.scanGamma * 1000)}`;
}

/**
 * Exact CPU mirror of `MARK_FRAGMENT_SHADER` compositing over `under` (`sRGB [0..1]`), verifying
 * dark-mode highlight vividness and WCAG AA contrast over light text.
 */
export function compositeMarkPixelCpu(
  under: RgbTuple,
  paperSample: RgbTuple,
  vLight: RgbTuple,
  vDark: RgbTuple,
  filter: PageColorFilter,
): [number, number, number] {
  const luminance = 0.299 * paperSample[0] + 0.587 * paperSample[1] + 0.114 * paperSample[2];
  const light = smoothstep(0.3, 0.6, luminance);
  const peakDark = Math.max(vDark[0], vDark[1], vDark[2]);
  const peakLight = Math.max(vLight[0], vLight[1], vLight[2]);

  let darkMark: [number, number, number];
  if (peakDark <= 1e-5) {
    darkMark = [under[0], under[1], under[2]];
  } else if (filter === 'dark') {
    if (peakDark > peakLight + 1e-4) {
      darkMark = [
        clamp01(under[0] + vDark[0] * (1 - under[0]) * 0.88),
        clamp01(under[1] + vDark[1] * (1 - under[1]) * 0.88),
        clamp01(under[2] + vDark[2] * (1 - under[2]) * 0.88),
      ];
    } else {
      const floorCh = Math.min(vLight[0], vLight[1], vLight[2]);
      const c0 = Math.max(vLight[0] - 0.75 * floorCh, 0);
      const c1 = Math.max(vLight[1] - 0.75 * floorCh, 0);
      const c2 = Math.max(vLight[2] - 0.75 * floorCh, 0);
      const peakChroma = Math.max(c0, c1, c2);
      let vivid: [number, number, number] =
        peakChroma > 1e-4
          ? [(c0 * 0.36) / peakChroma, (c1 * 0.36) / peakChroma, (c2 * 0.36) / peakChroma]
          : [vDark[0] * 0.45, vDark[1] * 0.45, vDark[2] * 0.45];
      const vLum = 0.299 * vivid[0] + 0.587 * vivid[1] + 0.114 * vivid[2];
      if (vLum > 0.3) {
        const s = 0.3 / vLum;
        vivid = [vivid[0] * s, vivid[1] * s, vivid[2] * s];
      }
      darkMark = [
        clamp01(under[0] + vivid[0] * (1 - under[0])),
        clamp01(under[1] + vivid[1] * (1 - under[1])),
        clamp01(under[2] + vivid[2] * (1 - under[2])),
      ];
    }
  } else {
    darkMark = [
      Math.max(under[0], vDark[0]),
      Math.max(under[1], vDark[1]),
      Math.max(under[2], vDark[2]),
    ];
  }

  const lightMark: [number, number, number] = [
    Math.min(under[0], vLight[0]),
    Math.min(under[1], vLight[1]),
    Math.min(under[2], vLight[2]),
  ];

  return [
    mix(darkMark[0], lightMark[0], light),
    mix(darkMark[1], lightMark[1], light),
    mix(darkMark[2], lightMark[2], light),
  ];
}

/**
 * Shared GLSL (`#version 300 es`) perceptual color filter functions embedded inline into the tile
 * fragment shader (zero extra render passes in flat view, `< 0.1 ms` GPU cost).
 */
export const PAGE_COLOR_FILTER_GLSL = `
const vec3 DARK_PAPER_LAB = vec3(0.2043780388, -0.0004065159, -0.0042380501);
const vec3 DARK_INK_LAB = vec3(0.9075091952, 0.0010539072, 0.0115794102);
const vec3 SEPIA_PAPER_LAB = vec3(0.9440421562, 0.0005579480, 0.0277920745);
const vec3 SEPIA_INK_LAB = vec3(0.2652831185, 0.0053151042, 0.0183892389);
const float OKLAB_GAMUT_KNEE = 0.80;

float fastCbrt(float x) {
  return x <= 0.0 ? 0.0 : pow(x, 1.0 / 3.0);
}

float srgbChannelToLinear(float c) {
  float v = clamp(c, 0.0, 1.0);
  return v <= 0.04045 ? (v / 12.92) : pow((v + 0.055) / 1.055, 2.4);
}

float linearChannelToSrgb(float c) {
  float v = clamp(c, 0.0, 1.0);
  return v <= 0.0031308 ? (12.92 * v) : (1.055 * pow(v, 1.0 / 2.4) - 0.055);
}

vec3 srgbToLinearRgb(vec3 srgb) {
  return vec3(
    srgbChannelToLinear(srgb.r),
    srgbChannelToLinear(srgb.g),
    srgbChannelToLinear(srgb.b)
  );
}

vec3 linearRgbToSrgb(vec3 lin) {
  return vec3(
    linearChannelToSrgb(lin.r),
    linearChannelToSrgb(lin.g),
    linearChannelToSrgb(lin.b)
  );
}

vec3 linearRgbToOklab(vec3 lin) {
  float l = 0.4122214708 * lin.r + 0.5363325363 * lin.g + 0.0514459929 * lin.b;
  float m = 0.2119034982 * lin.r + 0.6806995451 * lin.g + 0.1073969566 * lin.b;
  float s = 0.0883024619 * lin.r + 0.2817188376 * lin.g + 0.6299787005 * lin.b;

  float l_ = fastCbrt(l);
  float m_ = fastCbrt(m);
  float s_ = fastCbrt(s);

  return vec3(
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
  );
}

vec3 oklabToLinearRgb(vec3 lab) {
  float l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  float m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  float s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;

  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;

  return vec3(
     4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
}

bool oklabRayInGamut(float L, float kl, float km, float ks, float c) {
  float l_ = L + c * kl;
  float m_ = L + c * km;
  float s_ = L + c * ks;
  if (l_ < 0.0 || m_ < 0.0 || s_ < 0.0) {
    return false;
  }
  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;
  float r =  4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  float g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  float b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return r >= -1e-6 && r <= 1.0 + 1e-6 &&
         g >= -1e-6 && g <= 1.0 + 1e-6 &&
         b >= -1e-6 && b <= 1.0 + 1e-6;
}

vec3 softClampOklab(vec3 lab) {
  float L = clamp(lab.x, 0.0, 1.0);
  if (L <= 1e-5) {
    return vec3(0.0);
  }
  if (L >= 1.0 - 1e-5) {
    return vec3(1.0, 0.0, 0.0);
  }
  float C = length(lab.yz);
  if (C <= 1e-6) {
    return vec3(L, 0.0, 0.0);
  }
  vec2 u = lab.yz / C;
  float kl =  0.3963377774 * u.x + 0.2158037573 * u.y;
  float km = -0.1055613458 * u.x - 0.0638541728 * u.y;
  float ks = -0.0894841775 * u.x - 1.2914855480 * u.y;

  float lo = 0.0;
  float hi = 0.36;
  for (int i = 0; i < 12; i++) {
    float mid = 0.5 * (lo + hi);
    if (oklabRayInGamut(L, kl, km, ks, mid)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  float cMax = lo;
  if (cMax <= 1e-6) {
    return vec3(L, 0.0, 0.0);
  }
  float t = C / cMax;
  float f = t <= OKLAB_GAMUT_KNEE
    ? t
    : OKLAB_GAMUT_KNEE + ((1.0 - OKLAB_GAMUT_KNEE) * (t - OKLAB_GAMUT_KNEE)) / ((1.0 - OKLAB_GAMUT_KNEE) + (t - OKLAB_GAMUT_KNEE));
  return vec3(L, u * (f * cMax));
}

vec3 applyPageColorFilter(vec3 srgb, int colorFilter, float pageContrast, float scanGamma) {
  bool toneIdentity = abs(pageContrast - 1.0) < 1e-5 && abs(scanGamma - 1.0) < 1e-5;
  if (colorFilter == 0 && toneIdentity) {
    return srgb;
  }

  vec3 lin = srgbToLinearRgb(srgb);
  vec3 lab = linearRgbToOklab(lin);

  if (!toneIdentity) {
    float y = clamp(dot(lin, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    float yg = y <= 0.0 ? 0.0 : pow(y, scanGamma);
    float yc = clamp(0.5 + (yg - 0.5) * pageContrast, 0.0, 1.0);
    lab.x = y > 1e-6 ? clamp(lab.x * fastCbrt(yc / y), 0.0, 1.0) : fastCbrt(yc);
  }

  float C = length(lab.yz);
  float neutralWeight = 1.0 - smoothstep(0.008, 0.045, C);

  if (colorFilter == 1) {
    float invT = 1.0 - lab.x;
    float lInv = mix(DARK_PAPER_LAB.x, DARK_INK_LAB.x, invT);
    vec2 tint = mix(DARK_PAPER_LAB.yz, DARK_INK_LAB.yz, invT);
    lab.x = lInv;
    lab.yz = lab.yz + neutralWeight * tint;
  } else if (colorFilter == 2) {
    float lSepia = mix(SEPIA_INK_LAB.x, SEPIA_PAPER_LAB.x, lab.x);
    vec2 tint = mix(SEPIA_INK_LAB.yz, SEPIA_PAPER_LAB.yz, lab.x);
    float chromaScale = mix(0.94, 1.0, neutralWeight);
    lab.x = lSepia;
    lab.yz = lab.yz * chromaScale + neutralWeight * tint;
  }

  vec3 safeLab = softClampOklab(lab);
  vec3 linOut = clamp(oklabToLinearRgb(safeLab), 0.0, 1.0);
  return linearRgbToSrgb(linOut);
}
`;
