import { describe, expect, it } from 'vitest';

import {
  BASE_FONT_PX,
  changesLayout,
  colorFilterForFlowTheme,
  contentCss,
  DEFAULT_STYLE,
  flowThemeForColorFilter,
  isReadingStyle,
  THEMES,
  typographyCss,
} from './typography';

describe('typographyCss', () => {
  it('overrides whatever size and spacing the book asks for', () => {
    expect(typographyCss({ fontSizePx: 20, lineHeight: 1.4 })).toBe(
      'html { font-size: 20px !important; line-height: 1.4 !important; }',
    );
  });
});

describe('the reading style', () => {
  it('turns into CSS that sizes the root and keeps code in its own font', () => {
    const css = contentCss({ ...DEFAULT_STYLE, size: 150, family: 'serif', lineHeight: 1.7 });
    expect(css).toContain(`html { font-size: ${BASE_FONT_PX * 1.5}px !important;`);
    expect(css).toContain('line-height: 1.7 !important');
    expect(css).toMatch(/font-family: Charter/);
    expect(css).not.toMatch(/\bcode\b[^{]*\{[^}]*font-family/);
  });

  it("keeps the book's own font and line height when asked to", () => {
    const css = contentCss({ ...DEFAULT_STYLE, family: 'publisher', lineHeight: 0 });
    expect(css).not.toContain('font-family');
    expect(css).not.toMatch(/line-height/);
  });

  it("overrides the book's colors only away from a white page", () => {
    expect(contentCss({ ...DEFAULT_STYLE, theme: 'light' })).not.toContain('background-color: transparent');
    const dark = contentCss({ ...DEFAULT_STYLE, theme: 'dark' });
    expect(dark).toContain('background-color: transparent !important');
    expect(dark).toContain('color-scheme: dark');
  });

  it('knows which changes lay the text out again', () => {
    expect(changesLayout(DEFAULT_STYLE, { ...DEFAULT_STYLE, theme: 'sepia' })).toBe(false);
    expect(changesLayout(DEFAULT_STYLE, { ...DEFAULT_STYLE, size: 110 })).toBe(true);
    expect(changesLayout(DEFAULT_STYLE, { ...DEFAULT_STYLE, margin: 'wide' })).toBe(true);
    expect(changesLayout(DEFAULT_STYLE, { ...DEFAULT_STYLE, family: 'sans' })).toBe(true);
    expect(changesLayout(DEFAULT_STYLE, { ...DEFAULT_STYLE, lineHeight: 2 })).toBe(true);
  });

  it('accepts only a style the panel could have made', () => {
    expect(isReadingStyle(DEFAULT_STYLE)).toBe(true);
    expect(isReadingStyle({ ...DEFAULT_STYLE, size: 10 })).toBe(false);
    expect(isReadingStyle({ ...DEFAULT_STYLE, theme: 'neon' })).toBe(false);
    expect(isReadingStyle({ ...DEFAULT_STYLE, lineHeight: 0.5 })).toBe(false);
    expect(isReadingStyle({ ...DEFAULT_STYLE, family: 'Comic Sans' })).toBe(false);
    expect(isReadingStyle(null)).toBe(false);
  });

  it('maps pageColorFilter <-> flow Theme cleanly and keeps WCAG AA >= 4.5:1 contrast across all themes', () => {
    expect(flowThemeForColorFilter('none')).toBe('light');
    expect(flowThemeForColorFilter('dark')).toBe('dark');
    expect(flowThemeForColorFilter('sepia')).toBe('sepia');
    expect(colorFilterForFlowTheme('light')).toBe('none');
    expect(colorFilterForFlowTheme('dark')).toBe('dark');
    expect(colorFilterForFlowTheme('sepia')).toBe('sepia');

    const lum = (hex: string): number => {
      const ch = (at: number): number => {
        const v = parseInt(hex.slice(at, at + 2), 16) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
    };
    const ratio = (a: string, b: string): number => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };

    for (const [name, palette] of Object.entries(THEMES)) {
      expect(ratio(palette.color, palette.background), `${name} text contrast`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(palette.link, palette.background), `${name} link contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
