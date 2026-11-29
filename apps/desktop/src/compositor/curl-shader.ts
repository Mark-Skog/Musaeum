/**
 * Dedicated WebGL2 (`#version 300 es`) analytical page-curl shader program consuming offscreen
 * page textures and `paperColor` from `PageFboPool`.
 *
 * Evaluates all three analytical regions (`x > R`, `0 <= x <= R`, `x < 0`) per pixel with:
 * - C1-continuous cylinder unrolling (`alphaTop`, `alphaBot`) and flat backface reflection.
 * - Subpixel analytical anti-aliasing (`sdBoxSheet` + `fwidth`) on every folded edge.
 * - Soft exponential cast shadows from both the cylinder (`x > R`) and folded flap (`x < 0`).
 * - Real non-mirrored backface sampling in double spreads (`1 - pBack.x / a, pBack.y`) with subtle
 *   central spine gutter shading, and paper-tinted show-through (`mix(uPaperColor, front, 0.14)`)
 *   in single-page mode.
 * - Matte/satin paper lighting (`ambient >= 0.78`, soft Blinn-Phong ridge sheen, exact `1.0` on
 *   flat surfaces so start/end frames match static tile rendering with zero brightness shift).
 */

import type { CurlGeometry } from './curl-math';
import type { CapturedPageFbo, CapturedSpreadFbos } from './page-fbo';

export const CURL_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 a_clip;
void main() {
  gl_Position = vec4(a_clip, 0.0, 1.0);
}`;

export const CURL_FRAGMENT_SHADER = `#version 300 es
precision highp float;

const float PI = 3.141592653589793;
// normalize(vec3(-0.32, -0.42, 0.85))
const vec3 LIGHT_DIR = vec3(-0.32109125, -0.42143227, 0.85289864);
// normalize(LIGHT_DIR + vec3(0.0, 0.0, 1.0))
const vec3 HALF_DIR = vec3(-0.16700718, -0.21919692, 0.96124285);

uniform vec2 uViewport;
// (spineX, topY, pageWidth, pageHeight) in top-down device pixels
uniform vec4 uActiveRect;
uniform vec4 uUnderRect;
uniform vec4 uStaticOppositeRect;

uniform vec2 uOriginC;
uniform vec2 uNormalN;
uniform float uRadius;
uniform float uAspectA;
uniform float uProgress;

uniform int uIsSpread;
uniform int uMirrorX;
uniform int uHasFrontTex;
uniform int uHasBackTex;
uniform int uHasUnderTex;
uniform int uHasStaticOppositeTex;

uniform vec3 uPaperColor;
uniform vec3 uBackdropColor;

uniform sampler2D uFrontTex;
uniform sampler2D uBackTex;
uniform sampler2D uUnderTex;
uniform sampler2D uStaticOppositeTex;

out vec4 o_color;

float sdBoxSheet(vec2 p, float a) {
  vec2 halfSize = vec2(0.5 * a, 0.5);
  vec2 d = abs(p - halfSize) - halfSize;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

float sdScreenRect(vec2 px, vec4 rect) {
  vec2 halfSize = 0.5 * rect.zw;
  vec2 center = rect.xy + halfSize;
  vec2 d = abs(px - center) - halfSize;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

vec4 sampleScreenRectPage(sampler2D tex, int hasTex, vec2 px, vec4 rect) {
  if (hasTex == 0 || rect.z <= 0.0 || rect.w <= 0.0) {
    return vec4(uBackdropColor, 0.0);
  }
  float d = sdScreenRect(px, rect);
  float cov = 1.0 - smoothstep(-0.65, 0.65, d);
  if (cov <= 0.0) {
    return vec4(uBackdropColor, 0.0);
  }
  vec2 uv = clamp((px - rect.xy) / rect.zw, 0.0, 1.0);
  vec3 rgb = texture(tex, vec2(uv.x, 1.0 - uv.y)).rgb;
  return vec4(mix(uBackdropColor, rgb, cov), cov);
}

vec3 sampleFrontSheet(vec2 pFront) {
  if (uHasFrontTex == 0) {
    return uPaperColor;
  }
  float uLocal = clamp(pFront.x / max(uAspectA, 1e-4), 0.0, 1.0);
  float uTex = uMirrorX != 0 ? (1.0 - uLocal) : uLocal;
  float vTex = 1.0 - clamp(pFront.y, 0.0, 1.0);
  return texture(uFrontTex, vec2(uTex, vTex)).rgb;
}

vec3 sampleBackSheet(vec2 pBack) {
  float a = max(uAspectA, 1e-4);
  float vTex = 1.0 - clamp(pBack.y, 0.0, 1.0);
  if (uHasBackTex != 0) {
    float uLocal = clamp(1.0 - pBack.x / a, 0.0, 1.0);
    float uTex = uMirrorX != 0 ? (1.0 - uLocal) : uLocal;
    return texture(uBackTex, vec2(uTex, vTex)).rgb;
  }
  if (uIsSpread != 0) {
    return uPaperColor;
  }
  float uLocal = clamp(pBack.x / a, 0.0, 1.0);
  float uTex = uMirrorX != 0 ? (1.0 - uLocal) : uLocal;
  vec3 frontColor = uHasFrontTex != 0
    ? texture(uFrontTex, vec2(uTex, vTex)).rgb
    : uPaperColor;
  return mix(uPaperColor, frontColor, 0.14);
}

vec3 shadePaper(vec3 baseColor, vec3 normal3D, float specWeight) {
  float ndotl = max(dot(normal3D, LIGHT_DIR), 0.0);
  float diffuse = mix(0.78, 1.0, clamp(ndotl / LIGHT_DIR.z, 0.0, 1.03));
  float spec = pow(max(dot(normal3D, HALF_DIR), 0.0), 18.0) * 0.075 * specWeight;
  return clamp(baseColor * diffuse + vec3(spec), 0.0, 1.0);
}

void main() {
  vec2 fragPx = vec2(gl_FragCoord.x, uViewport.y - gl_FragCoord.y);
  float pageH = max(1.0, uActiveRect.w);
  float pxUnit = 1.0 / pageH;

  float rawDx = fragPx.x - uActiveRect.x;
  vec2 q = vec2((uMirrorX != 0 ? -rawDx : rawDx) / pageH, (fragPx.y - uActiveRect.y) / pageH);

  float r = max(uRadius, 0.0);
  float x = dot(q - uOriginC, uNormalN);

  // Unconditional C1-continuous evaluation of pBack and pFront so hardware fwidth() is exact everywhere.
  vec2 pBack;
  vec2 pFront;
  if (x <= 0.0 || r <= 1e-6) {
    pBack = q + (PI * r - 2.0 * x) * uNormalN;
    pFront = q;
  } else {
    float s = clamp(x / r, 0.0, 1.0);
    float asinS = asin(s);
    pBack = q + ((PI - asinS) * r - x) * uNormalN;
    pFront = q + (asinS * r - x) * uNormalN;
  }

  float dBack = sdBoxSheet(pBack, uAspectA);
  float dFront = sdBoxSheet(pFront, uAspectA);
  float aaBack = clamp(fwidth(dBack), 0.75 * pxUnit, 6.0 * pxUnit);
  float aaFront = clamp(fwidth(dFront), 0.75 * pxUnit, 6.0 * pxUnit);

  float radiusFade = smoothstep(0.0, 0.035, r);
  vec2 nScreen = vec2(uMirrorX != 0 ? -uNormalN.x : uNormalN.x, uNormalN.y);

  // Underlying revealed page (uUnderTex) + soft exponential cylinder cast shadow for x > r.
  vec4 underSample = sampleScreenRectPage(uUnderTex, uHasUnderTex, fragPx, uUnderRect);
  vec3 underRgb = underSample.rgb;
  if (r > 1e-5 && underSample.a > 0.0 && x > 0.0) {
    vec2 qCrest = q - max(x - r, 0.0) * uNormalN;
    vec2 pCrest = qCrest + (0.5 * PI - 1.0) * r * uNormalN;
    float axialMask = 1.0 - smoothstep(0.0, max(0.04, 0.9 * r), sdBoxSheet(pCrest, uAspectA));
    float penumbra = max(1e-4, 0.95 * r);
    float cylShadow = 0.28 * radiusFade * axialMask * exp(-max(x - r, 0.0) / penumbra);
    underRgb = mix(uBackdropColor, underRgb * (1.0 - cylShadow), underSample.a);
  }

  // Signed distance of the upper folded flap shifted slightly along light direction for cast shadow.
  vec2 shadowShift = vec2(uMirrorX != 0 ? -0.32 : 0.32, 0.42) * (0.42 * r);
  vec2 qShadow = q - shadowShift;
  float xShadow = dot(qShadow - uOriginC, uNormalN);
  vec2 pBackShadow = qShadow + (PI * r - 2.0 * xShadow) * uNormalN;
  float dBackShadow = sdBoxSheet(pBackShadow, uAspectA);
  float flapOcclusion = 0.24 * radiusFade * exp(-max(dBackShadow, 0.0) / max(1e-4, 0.72 * r));

  // In single-page mode, any flap overhanging into the empty stage (q.x < 0) fades before t = 1
  // so landing is pixel-identical to the static single-page layout.
  float singleOverhangFade = (uIsSpread == 0 && q.x < 0.0)
    ? (1.0 - smoothstep(0.84, 0.99, uProgress))
    : 1.0;

  vec3 color = underRgb;
  float pagePresence = underSample.a;

  if (x > r + pxUnit) {
    // Region 1 (x > uRadius): revealed underlying page with cylinder cast shadow.
    color = underRgb;
  } else if (x >= 0.0 && r > 1e-6) {
    // Region 2 (0 <= x <= uRadius): cylinder upper branch (back) over lower branch (front) over under.
    float cylMask = 1.0 - smoothstep(-0.65 * pxUnit, 0.65 * pxUnit, x - r);
    float s = clamp(x / r, 0.0, 1.0);
    float cosTheta = sqrt(max(0.0, 1.0 - s * s));

    vec3 cylLayer = underRgb;
    float cylPresence = underSample.a;

    float frontCov = (1.0 - smoothstep(-0.65 * aaFront, 0.65 * aaFront, dFront)) * cylMask;
    if (frontCov > 0.0) {
      vec3 nBot = normalize(vec3(-s * nScreen.x, -s * nScreen.y, max(cosTheta, 1e-3)));
      float creaseAo = 1.0 - flapOcclusion * (1.0 - s);
      vec3 frontRgb = shadePaper(sampleFrontSheet(pFront), nBot, 0.25 * s) * creaseAo;
      cylLayer = mix(cylLayer, frontRgb, frontCov);
      cylPresence = max(cylPresence, frontCov);
    }

    float backCov =
      (1.0 - smoothstep(-0.65 * aaBack, 0.65 * aaBack, dBack)) * cylMask * singleOverhangFade;
    if (backCov > 0.0) {
      vec3 nTop = normalize(vec3(s * nScreen.x, s * nScreen.y, max(cosTheta, 1e-3)));
      vec3 backRgb = shadePaper(sampleBackSheet(pBack), nTop, s);
      cylLayer = mix(cylLayer, backRgb, backCov);
      cylPresence = max(cylPresence, backCov);
    }

    color = cylLayer;
    pagePresence = cylPresence;
  } else {
    // Region 3 (x < 0): flat turned backface (z = 2R) over flat front (q.x >= 0) or static opposite (q.x < 0).
    vec3 baseRgb = uBackdropColor;
    float baseCov = 0.0;
    if (q.x >= 0.0) {
      float flatFrontCov = 1.0 - smoothstep(-0.65 * pxUnit, 0.65 * pxUnit, dFront);
      if (flatFrontCov > 0.0) {
        baseRgb = mix(uBackdropColor, sampleFrontSheet(q), flatFrontCov);
        baseCov = flatFrontCov;
      }
    } else if (uIsSpread != 0) {
      vec4 oppSample = sampleScreenRectPage(
        uStaticOppositeTex,
        uHasStaticOppositeTex,
        fragPx,
        uStaticOppositeRect
      );
      baseRgb = oppSample.rgb;
      baseCov = oppSample.a;
    }

    if (baseCov > 0.0 && r > 1e-5) {
      baseRgb = mix(uBackdropColor, baseRgb * (1.0 - flapOcclusion), baseCov);
    }

    float flatBackCov =
      (1.0 - smoothstep(-0.65 * aaBack, 0.65 * aaBack, dBack)) * singleOverhangFade;
    if (flatBackCov > 0.0) {
      vec3 flatBackRgb = sampleBackSheet(pBack);
      color = mix(baseRgb, flatBackRgb, flatBackCov);
      pagePresence = max(baseCov, flatBackCov);
    } else {
      color = baseRgb;
      pagePresence = baseCov;
    }
  }

  // Subtle central spine gutter shading in double-spread mode, fading out cleanly when R -> 0.
  if (uIsSpread != 0 && pagePresence > 0.0 && r > 1e-5) {
    float gutter = 1.0 - 0.085 * radiusFade * exp(-abs(q.x) / 0.032) * pagePresence;
    color *= gutter;
  }

  o_color = vec4(color, 1.0);
}`;

const FULLSCREEN_CLIP_QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);

const ZERO_RECT: readonly [number, number, number, number] = [0, 0, 0, 0];

const TEXTURE_UNIT_FRONT = 2;
const TEXTURE_UNIT_BACK = 3;
const TEXTURE_UNIT_UNDER = 4;
const TEXTURE_UNIT_STATIC_OPPOSITE = 5;

export interface ResolvedCurlSheets {
  readonly front: CapturedPageFbo | null;
  readonly back: CapturedPageFbo | null;
  readonly under: CapturedPageFbo | null;
  readonly staticOpposite: CapturedPageFbo | null;
  readonly activeRect: readonly [number, number, number, number];
  readonly effectiveSpread: boolean;
}

/**
 * Maps `CapturedSpreadFbos` + `CurlGeometry` onto the 4 shader texture slots, gracefully handling
 * single pages, standard double spreads, solo covers (`[BLANK, 0]`), odd final pages (`[N, BLANK]`),
 * and mixed landscape rows without ever binding a null texture.
 */
export function resolveCurlSheets(
  fbos: CapturedSpreadFbos,
  geometry: CurlGeometry,
  fallbackWidth: number,
  fallbackHeight: number,
): ResolvedCurlSheets {
  const { mirrorX } = geometry;

  if (!fbos.doubleSpread) {
    const front = fbos.curr;
    const under = fbos.next;
    const refRect = front?.viewportRect ?? under?.viewportRect ?? {
      x: 0,
      y: 0,
      width: Math.max(1, fallbackWidth),
      height: Math.max(1, fallbackHeight),
    };
    const spineX = mirrorX ? refRect.x + refRect.width : refRect.x;
    return {
      front,
      back: null,
      under,
      staticOpposite: null,
      activeRect: [spineX, refRect.y, refRect.width, refRect.height],
      effectiveSpread: false,
    };
  }

  // Double-spread mode:
  // - `mirrorX === false` (LTR forward / RTL backward): right leaf peels across central spine onto left.
  // - `mirrorX === true`  (LTR backward / RTL forward): left leaf peels across central spine onto right.
  const preferredFront = mirrorX ? fbos.currLeft : fbos.currRight;
  const fallbackSoloFront = mirrorX ? fbos.currRight : fbos.currLeft;

  if (preferredFront === null && fallbackSoloFront !== null) {
    // Mixed solo landscape row transitioning to/from a two-page spread: peel the solo sheet cleanly.
    const r = fallbackSoloFront.viewportRect;
    const spineX = mirrorX ? r.x + r.width : r.x;
    const under = mirrorX ? (fbos.nextLeft ?? fbos.nextRight) : (fbos.nextRight ?? fbos.nextLeft);
    return {
      front: fallbackSoloFront,
      back: null,
      under,
      staticOpposite: null,
      activeRect: [spineX, r.y, r.width, r.height],
      effectiveSpread: false,
    };
  }

  const front = preferredFront;
  const under = mirrorX ? fbos.nextLeft : fbos.nextRight;
  const back = mirrorX ? fbos.nextRight : fbos.nextLeft;
  const staticOpposite = mirrorX ? fbos.currRight : fbos.currLeft;

  let spineX = fallbackWidth * 0.5;
  let topY = 0;
  let pageW = Math.max(1, fallbackWidth * 0.45);
  let pageH = Math.max(1, fallbackHeight);

  if (front !== null) {
    const r = front.viewportRect;
    spineX = mirrorX ? r.x + r.width : r.x;
    topY = r.y;
    pageW = r.width;
    pageH = r.height;
  } else if (staticOpposite !== null) {
    const r = staticOpposite.viewportRect;
    spineX = mirrorX ? r.x : r.x + r.width;
    topY = r.y;
    pageW = r.width;
    pageH = r.height;
  }

  return {
    front,
    back,
    under,
    staticOpposite,
    activeRect: [spineX, topY, pageW, pageH],
    effectiveSpread: true,
  };
}

function rectTuple(
  entry: CapturedPageFbo | null,
): readonly [number, number, number, number] {
  if (entry === null) {
    return ZERO_RECT;
  }
  const r = entry.viewportRect;
  return [r.x, r.y, r.width, r.height];
}

export class CurlShaderPipeline {
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private dummyTexture: WebGLTexture | null = null;

  private uViewport: WebGLUniformLocation | null = null;
  private uActiveRect: WebGLUniformLocation | null = null;
  private uUnderRect: WebGLUniformLocation | null = null;
  private uStaticOppositeRect: WebGLUniformLocation | null = null;
  private uOriginC: WebGLUniformLocation | null = null;
  private uNormalN: WebGLUniformLocation | null = null;
  private uRadius: WebGLUniformLocation | null = null;
  private uAspectA: WebGLUniformLocation | null = null;
  private uProgress: WebGLUniformLocation | null = null;
  private uIsSpread: WebGLUniformLocation | null = null;
  private uMirrorX: WebGLUniformLocation | null = null;
  private uHasFrontTex: WebGLUniformLocation | null = null;
  private uHasBackTex: WebGLUniformLocation | null = null;
  private uHasUnderTex: WebGLUniformLocation | null = null;
  private uHasStaticOppositeTex: WebGLUniformLocation | null = null;
  private uPaperColor: WebGLUniformLocation | null = null;
  private uBackdropColor: WebGLUniformLocation | null = null;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    link: (gl: WebGL2RenderingContext, vertex: string, fragment: string) => WebGLProgram,
  ) {
    this.recreate(link);
  }

  recreate(
    link: (gl: WebGL2RenderingContext, vertex: string, fragment: string) => WebGLProgram,
  ): void {
    const { gl } = this;
    const program = link(gl, CURL_VERTEX_SHADER, CURL_FRAGMENT_SHADER);
    this.program = program;

    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'uFrontTex'), TEXTURE_UNIT_FRONT);
    gl.uniform1i(gl.getUniformLocation(program, 'uBackTex'), TEXTURE_UNIT_BACK);
    gl.uniform1i(gl.getUniformLocation(program, 'uUnderTex'), TEXTURE_UNIT_UNDER);
    gl.uniform1i(
      gl.getUniformLocation(program, 'uStaticOppositeTex'),
      TEXTURE_UNIT_STATIC_OPPOSITE,
    );

    this.uViewport = gl.getUniformLocation(program, 'uViewport');
    this.uActiveRect = gl.getUniformLocation(program, 'uActiveRect');
    this.uUnderRect = gl.getUniformLocation(program, 'uUnderRect');
    this.uStaticOppositeRect = gl.getUniformLocation(program, 'uStaticOppositeRect');
    this.uOriginC = gl.getUniformLocation(program, 'uOriginC');
    this.uNormalN = gl.getUniformLocation(program, 'uNormalN');
    this.uRadius = gl.getUniformLocation(program, 'uRadius');
    this.uAspectA = gl.getUniformLocation(program, 'uAspectA');
    this.uProgress = gl.getUniformLocation(program, 'uProgress');
    this.uIsSpread = gl.getUniformLocation(program, 'uIsSpread');
    this.uMirrorX = gl.getUniformLocation(program, 'uMirrorX');
    this.uHasFrontTex = gl.getUniformLocation(program, 'uHasFrontTex');
    this.uHasBackTex = gl.getUniformLocation(program, 'uHasBackTex');
    this.uHasUnderTex = gl.getUniformLocation(program, 'uHasUnderTex');
    this.uHasStaticOppositeTex = gl.getUniformLocation(program, 'uHasStaticOppositeTex');
    this.uPaperColor = gl.getUniformLocation(program, 'uPaperColor');
    this.uBackdropColor = gl.getUniformLocation(program, 'uBackdropColor');

    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, FULLSCREEN_CLIP_QUAD, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);

    // 1x1 complete RGBA8 fallback texture bound to unused sampler units so ANGLE/D3D11 never warns.
    const dummy = gl.createTexture();
    this.dummyTexture = dummy;
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_FRONT);
    gl.bindTexture(gl.TEXTURE_2D, dummy);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  draw(
    width: number,
    height: number,
    fbos: CapturedSpreadFbos,
    geometry: CurlGeometry,
    backdropColor: readonly [number, number, number],
  ): void {
    if (this.program === null || this.vao === null || this.dummyTexture === null) {
      return;
    }
    const { gl } = this;
    const sheets = resolveCurlSheets(fbos, geometry, width, height);
    const paperColor = sheets.front?.slot.paperColor ?? [1, 1, 1];
    const underRect = rectTuple(sheets.under);
    const oppRect = rectTuple(sheets.staticOpposite);
    const activeA =
      sheets.activeRect[3] > 0
        ? sheets.activeRect[2] / sheets.activeRect[3]
        : geometry.aspectA;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);

    this.bindSlotTexture(TEXTURE_UNIT_FRONT, sheets.front?.slot.texture ?? null);
    this.bindSlotTexture(TEXTURE_UNIT_BACK, sheets.back?.slot.texture ?? null);
    this.bindSlotTexture(TEXTURE_UNIT_UNDER, sheets.under?.slot.texture ?? null);
    this.bindSlotTexture(
      TEXTURE_UNIT_STATIC_OPPOSITE,
      sheets.staticOpposite?.slot.texture ?? null,
    );

    gl.uniform2f(this.uViewport, width, height);
    gl.uniform4f(
      this.uActiveRect,
      sheets.activeRect[0],
      sheets.activeRect[1],
      sheets.activeRect[2],
      sheets.activeRect[3],
    );
    gl.uniform4f(this.uUnderRect, underRect[0], underRect[1], underRect[2], underRect[3]);
    gl.uniform4f(this.uStaticOppositeRect, oppRect[0], oppRect[1], oppRect[2], oppRect[3]);
    gl.uniform2f(this.uOriginC, geometry.originC.x, geometry.originC.y);
    gl.uniform2f(this.uNormalN, geometry.normalN.x, geometry.normalN.y);
    gl.uniform1f(this.uRadius, geometry.radiusR);
    gl.uniform1f(this.uAspectA, activeA);
    gl.uniform1f(this.uProgress, geometry.progress);
    gl.uniform1i(this.uIsSpread, sheets.effectiveSpread ? 1 : 0);
    gl.uniform1i(this.uMirrorX, geometry.mirrorX ? 1 : 0);
    gl.uniform1i(this.uHasFrontTex, sheets.front !== null ? 1 : 0);
    gl.uniform1i(this.uHasBackTex, sheets.back !== null ? 1 : 0);
    gl.uniform1i(this.uHasUnderTex, sheets.under !== null ? 1 : 0);
    gl.uniform1i(this.uHasStaticOppositeTex, sheets.staticOpposite !== null ? 1 : 0);
    gl.uniform3fv(this.uPaperColor, paperColor);
    gl.uniform3fv(this.uBackdropColor, backdropColor);

    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);

    // Unbind page FBO textures from units 2..5 so future offscreen renders into those FBOs never
    // trigger a WebGL2 feedback-loop warning!
    for (const unit of [
      TEXTURE_UNIT_FRONT,
      TEXTURE_UNIT_BACK,
      TEXTURE_UNIT_UNDER,
      TEXTURE_UNIT_STATIC_OPPOSITE,
    ]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  private bindSlotTexture(unit: number, texture: WebGLTexture | null): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture ?? this.dummyTexture);
  }

  resetAfterContextLoss(): void {
    this.program = null;
    this.vao = null;
    this.vbo = null;
    this.dummyTexture = null;
  }

  destroy(): void {
    const { gl } = this;
    for (const unit of [
      TEXTURE_UNIT_FRONT,
      TEXTURE_UNIT_BACK,
      TEXTURE_UNIT_UNDER,
      TEXTURE_UNIT_STATIC_OPPOSITE,
    ]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.activeTexture(gl.TEXTURE0);

    if (this.dummyTexture !== null) {
      gl.deleteTexture(this.dummyTexture);
      this.dummyTexture = null;
    }
    if (this.vbo !== null) {
      gl.deleteBuffer(this.vbo);
      this.vbo = null;
    }
    if (this.vao !== null) {
      gl.deleteVertexArray(this.vao);
      this.vao = null;
    }
    if (this.program !== null) {
      gl.deleteProgram(this.program);
      this.program = null;
    }
    this.uViewport = null;
    this.uActiveRect = null;
    this.uUnderRect = null;
    this.uStaticOppositeRect = null;
    this.uOriginC = null;
    this.uNormalN = null;
    this.uRadius = null;
    this.uAspectA = null;
    this.uProgress = null;
    this.uIsSpread = null;
    this.uMirrorX = null;
    this.uHasFrontTex = null;
    this.uHasBackTex = null;
    this.uHasUnderTex = null;
    this.uHasStaticOppositeTex = null;
    this.uPaperColor = null;
    this.uBackdropColor = null;
  }
}
