/**
 * The WebGL2 side of the compositor: one texture array holding every resident tile, and
 * one instanced draw call per frame. WebGL2 is the baseline because this is the renderer
 * Windows and macOS both have on an `OffscreenCanvas`; nothing here needs compute.
 */

import {
  DEFAULT_PAGE_COLOR_SETTINGS,
  normalizePageColorSettings,
  type PageColorSettings,
  pageColorSettingsEqual,
  TILE_SIZE,
} from '../protocol';
import {
  deriveBackdropColor,
  deriveFilteredPaperColor,
  formatColorSettingsKey,
  PAGE_COLOR_FILTER_GLSL,
  pageColorFilterToUniform,
} from './color-filter';
import type { CurlGeometry } from './curl-math';
import { CurlShaderPipeline } from './curl-shader';
import type { QuadSink } from './frame-planner';
import {
  type CapturedSpreadFbos,
  captureSpreadFbos,
  DEFAULT_PAGE_FBO_IDLE_MS,
  PageFboPool,
  type PageFboSlot,
  type PageFboSlotId,
  type PageRectCss,
  sampleBorderPaperColor,
  type SpreadFboCaptureDeps,
} from './page-fbo';
import { layersForBudget } from './tile-cache';

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec4 a_destination;
layout(location = 1) in vec4 a_source;
layout(location = 2) in float a_layer;
uniform vec2 u_viewport;
out vec2 v_uv;
flat out float v_layer;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 position = a_destination.xy + corner * a_destination.zw;
  v_uv = mix(a_source.xy, a_source.zw, corner);
  v_layer = a_layer;
  vec2 clip = position / u_viewport * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 v_uv;
flat in float v_layer;
uniform sampler2DArray u_tiles;
uniform vec3 u_paper;
uniform int u_colorFilter;
uniform float u_pageContrast;
uniform float u_scanGamma;
out vec4 o_color;
${PAGE_COLOR_FILTER_GLSL}
void main() {
  // A negative layer marks a plate (u_paper is already pre-filtered on the CPU).
  if (v_layer < 0.0) {
    o_color = vec4(u_paper, 1.0);
    return;
  }
  vec3 raw = texture(u_tiles, vec3(v_uv, v_layer)).rgb;
  o_color = vec4(applyPageColorFilter(raw, u_colorFilter, u_pageContrast, u_scanGamma), 1.0);
}`;

const FLOATS_PER_QUAD = 9;
const MAX_QUADS = 8192;

/**
 * Marks over the pages: highlights, underlines, the selection. Each is any four-cornered shape,
 * since text can be turned on its page, with two colors: one for light paper and one for dark.
 *
 * The tiles of a frame are drawn into a texture first, and each mark reads the pixel under it
 * from that texture. How to mix it decides by the paper around that pixel, not by the pixel: the
 * mean of the 16 by 16 block it is in (a level of the texture's mipmaps), where thin type weighs
 * little, so a white letter on a black page counts as black paper. Over light paper it takes the
 * minimum, as a highlighter does: white paper takes the color, black ink stays black, and two
 * marks over each other do not darken. Over a dark page it takes the maximum with the dark
 * color, the same thing the other way round: the dark paper takes a dimmer color and white type
 * stays white. In between, a smooth mix of the two. A mark with white as its light color and
 * black as its dark one changes nothing, which is how the first "mark" of every frame brings the
 * tiles from the texture onto the screen.
 */
const MARK_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec4 a_top;
layout(location = 1) in vec4 a_bottom;
layout(location = 2) in vec3 a_light;
layout(location = 3) in vec3 a_dark;
uniform vec2 u_viewport;
flat out vec3 v_light;
flat out vec3 v_dark;
void main() {
  // Corners come top left, top right, bottom right, bottom left; the strip wants the bottom ones
  // the other way round.
  vec2 position = gl_VertexID == 0 ? a_top.xy : gl_VertexID == 1 ? a_top.zw : gl_VertexID == 2 ? a_bottom.zw : a_bottom.xy;
  v_light = a_light;
  v_dark = a_dark;
  vec2 clip = position / u_viewport * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}`;

const MARK_FRAGMENT_SHADER = `#version 300 es
// highp, as the vertex shader has it: a uniform shared by both stages must agree on precision.
precision highp float;
flat in vec3 v_light;
flat in vec3 v_dark;
uniform sampler2D u_frame;
uniform vec2 u_viewport;
uniform float u_paperLevel;
uniform int u_colorFilter;
out vec4 o_color;
void main() {
  vec3 under = texelFetch(u_frame, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 paper = textureLod(u_frame, gl_FragCoord.xy / vec2(textureSize(u_frame, 0)), u_paperLevel).rgb;
  float luminance = dot(paper, vec3(0.299, 0.587, 0.114));
  float light = smoothstep(0.30, 0.60, luminance);
  float peakDark = max(v_dark.r, max(v_dark.g, v_dark.b));
  float peakLight = max(v_light.r, max(v_light.g, v_light.b));
  vec3 darkMark;
  if (peakDark <= 1e-5) {
    darkMark = under;
  } else if (u_colorFilter == 1) {
    if (peakDark > peakLight + 1e-4) {
      darkMark = clamp(under + v_dark * (1.0 - under) * 0.88, 0.0, 1.0);
    } else {
      float floorCh = min(v_light.r, min(v_light.g, v_light.b));
      vec3 chroma = max(v_light - 0.75 * floorCh, vec3(0.0));
      float peakChroma = max(chroma.r, max(chroma.g, chroma.b));
      vec3 vivid = peakChroma > 1e-4 ? chroma * (0.36 / peakChroma) : v_dark * 0.45;
      float vLum = dot(vivid, vec3(0.299, 0.587, 0.114));
      if (vLum > 0.30) {
        vivid *= 0.30 / vLum;
      }
      darkMark = clamp(under + vivid * (1.0 - under), 0.0, 1.0);
    }
  } else {
    darkMark = max(under, v_dark);
  }
  o_color = vec4(mix(darkMark, min(under, v_light), light), 1.0);
}`;

const FLOATS_PER_MARK = 14;
const MAX_MARKS = 16384;
/** The light and dark colors of the mark that only copies the frame. */
const COPY_LIGHT: readonly [number, number, number] = [1, 1, 1];
const COPY_DARK: readonly [number, number, number] = [0, 0, 0];
/** The mipmap level whose texels are the paper a mark decides by: 16 by 16 pixels. */
const PAPER_LEVEL = 4;

export class TileRenderer implements QuadSink {
  private readonly gl: WebGL2RenderingContext;
  private readonly quads = new Float32Array(MAX_QUADS * FLOATS_PER_QUAD);
  private quadCount = 0;
  private viewportUniform: WebGLUniformLocation | null = null;
  private paperUniform: WebGLUniformLocation | null = null;
  private colorFilterUniform: WebGLUniformLocation | null = null;
  private pageContrastUniform: WebGLUniformLocation | null = null;
  private scanGammaUniform: WebGLUniformLocation | null = null;
  private readonly marks = new Float32Array(MAX_MARKS * FLOATS_PER_MARK);
  /** The first mark of every frame is the copy of the tiles, so real marks start at 1. */
  private markCount = 1;
  /** Where the tiles of a frame are drawn, for the marks to read what is under them. */
  private frame: WebGLFramebuffer | null = null;
  private frameTexture: WebGLTexture | null = null;
  private markPaperLevelUniform: WebGLUniformLocation | null = null;
  private markColorFilterUniform: WebGLUniformLocation | null = null;
  /** The paper level the frame texture has, smaller on a canvas too small for the full one. */
  private paperLevel = 0;
  private frameWidth = 0;
  private frameHeight = 0;
  private tileTexture: WebGLTexture | null = null;
  private tileProgram: WebGLProgram | null = null;
  private tileVertexArray: WebGLVertexArrayObject | null = null;
  private tileBuffer: WebGLBuffer | null = null;
  private markProgram: WebGLProgram | null = null;
  private markVertexArray: WebGLVertexArrayObject | null = null;
  private markBuffer: WebGLBuffer | null = null;
  private markViewportUniform: WebGLUniformLocation | null = null;
  private curlShader: CurlShaderPipeline | null = null;
  private colorSettings: PageColorSettings = DEFAULT_PAGE_COLOR_SETTINGS;
  private paperColor: [number, number, number] = deriveFilteredPaperColor(DEFAULT_PAGE_COLOR_SETTINGS);
  private backdropColor: [number, number, number] = deriveBackdropColor('none');
  private colorRevision = 0;
  private colorKey = formatColorSettingsKey(DEFAULT_PAGE_COLOR_SETTINGS);
  private readonly contextListeners = new AbortController();
  private destroyed = false;
  /** Marks dropped because a frame had more than `MAX_MARKS`. Should stay at zero. */
  droppedMarks = 0;
  /** Quads dropped because the frame exceeded `MAX_QUADS`. Should stay at zero. */
  droppedQuads = 0;
  readonly gpuName: string;
  /** Layers in the texture array: as many as the budget pays for and the GPU allows. */
  readonly layers: number;
  /** Offscreen page FBO pool (up to 6 RGBA8 textures) for physical page-curl transitions. */
  readonly pageFboPool: PageFboPool;

  constructor(
    private readonly canvas: OffscreenCanvas,
    budgetBytes: number,
    onContextLost: () => void,
    onContextRestored: () => void,
  ) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (gl === null) {
      throw new Error('WebGL2 is not available on OffscreenCanvas');
    }
    this.gl = gl;
    this.pageFboPool = new PageFboPool(gl);

    const maxLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
    this.layers = layersForBudget(budgetBytes, maxLayers);
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    this.gpuName = debug
      ? (gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) as string)
      : (gl.getParameter(gl.RENDERER) as string);

    const { signal } = this.contextListeners;
    canvas.addEventListener(
      'webglcontextlost',
      (event) => {
        if (this.destroyed) {
          return;
        }
        event.preventDefault();
        this.pageFboPool.resetAfterContextLoss();
        this.curlShader?.resetAfterContextLoss();
        onContextLost();
      },
      { signal },
    );
    canvas.addEventListener(
      'webglcontextrestored',
      () => {
        if (this.destroyed) {
          return;
        }
        this.createResources();
        onContextRestored();
      },
      { signal },
    );
    this.createResources();
  }

  /** Everything here is lost with the context and created again after a restore. */
  private createResources(): void {
    const { gl } = this;
    const program = linkProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
    this.tileProgram = program;
    gl.useProgram(program);
    this.viewportUniform = gl.getUniformLocation(program, 'u_viewport');
    this.paperUniform = gl.getUniformLocation(program, 'u_paper');
    this.colorFilterUniform = gl.getUniformLocation(program, 'u_colorFilter');
    this.pageContrastUniform = gl.getUniformLocation(program, 'u_pageContrast');
    this.scanGammaUniform = gl.getUniformLocation(program, 'u_scanGamma');
    gl.uniform1i(gl.getUniformLocation(program, 'u_tiles'), 0);

    const texture = gl.createTexture();
    this.tileTexture = texture;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, TILE_SIZE, TILE_SIZE, this.layers);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    const buffer = gl.createBuffer();
    this.tileBuffer = buffer;
    this.tileVertexArray = gl.createVertexArray();
    gl.bindVertexArray(this.tileVertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.quads.byteLength, gl.DYNAMIC_DRAW);
    const stride = FLOATS_PER_QUAD * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 32);
    gl.vertexAttribDivisor(2, 1);

    const markProgram = linkProgram(gl, MARK_VERTEX_SHADER, MARK_FRAGMENT_SHADER);
    this.markProgram = markProgram;
    this.markViewportUniform = gl.getUniformLocation(markProgram, 'u_viewport');
    gl.useProgram(markProgram);
    gl.uniform1i(gl.getUniformLocation(markProgram, 'u_frame'), 1);
    this.markPaperLevelUniform = gl.getUniformLocation(markProgram, 'u_paperLevel');
    this.markColorFilterUniform = gl.getUniformLocation(markProgram, 'u_colorFilter');
    gl.useProgram(program);
    // The frame texture, on unit 1, made in `fitFrame`; the tiles stay on unit 0, which `upload`
    // relies on.
    this.frame = gl.createFramebuffer();
    this.frameWidth = 0;
    this.frameHeight = 0;
    this.fitFrame();
    this.markBuffer = gl.createBuffer();
    this.markVertexArray = gl.createVertexArray();
    gl.bindVertexArray(this.markVertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.markBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.marks.byteLength, gl.DYNAMIC_DRAW);
    const markStride = FLOATS_PER_MARK * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, markStride, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, markStride, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, markStride, 32);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, markStride, 44);
    gl.vertexAttribDivisor(3, 1);

    if (this.curlShader === null) {
      this.curlShader = new CurlShaderPipeline(gl, linkProgram);
    } else {
      this.curlShader.recreate(linkProgram);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.bindVertexArray(this.tileVertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tileBuffer);
    gl.useProgram(program);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.uploadColorUniforms();
  }

  private uploadColorUniforms(): void {
    const { gl } = this;
    const filterCode = pageColorFilterToUniform(this.colorSettings.pageColorFilter);
    if (this.markProgram !== null) {
      gl.useProgram(this.markProgram);
      gl.uniform1i(this.markColorFilterUniform, filterCode);
    }
    if (this.tileProgram !== null) {
      gl.useProgram(this.tileProgram);
      gl.uniform3fv(this.paperUniform, this.paperColor);
      gl.uniform1i(this.colorFilterUniform, filterCode);
      gl.uniform1f(this.pageContrastUniform, this.colorSettings.pageContrast);
      gl.uniform1f(this.scanGammaUniform, this.colorSettings.scanGamma);
    }
    gl.clearColor(this.backdropColor[0], this.backdropColor[1], this.backdropColor[2], 1);
  }

  get currentColorSettings(): PageColorSettings {
    return this.colorSettings;
  }

  get currentPaperColor(): readonly [number, number, number] {
    return this.paperColor;
  }

  get currentBackdropColor(): readonly [number, number, number] {
    return this.backdropColor;
  }

  /** Monotonic key segment invalidating `PageFboPool` caches whenever color filter settings change. */
  get colorFilterKey(): string {
    return `${this.colorRevision}:${this.colorKey}`;
  }

  /**
   * Updates the active perceptual color filter, scan contrast, and gamma, synchronizing `u_paper`,
   * canvas `clearColor` / `uBackdropColor`, and invalidating cached `PageFboPool` textures cleanly.
   * Returns `true` when settings changed.
   */
  setColorSettings(next: Partial<PageColorSettings> | null | undefined): boolean {
    if (this.destroyed) {
      return false;
    }
    const normalized = normalizePageColorSettings(next);
    if (pageColorSettingsEqual(this.colorSettings, normalized)) {
      return false;
    }
    this.colorSettings = normalized;
    this.paperColor = deriveFilteredPaperColor(normalized);
    this.backdropColor = deriveBackdropColor(normalized.pageColorFilter);
    this.colorRevision++;
    this.colorKey = formatColorSettingsKey(normalized);
    this.pageFboPool.invalidateAll();
    this.uploadColorUniforms();
    return true;
  }

  /**
   * Invalidates cached page FBO slots (either specific `pages` whose `CropBox` updated or all slots
   * when `pages` is omitted) without leaking WebGL2 textures or framebuffers.
   */
  invalidatePageFbos(pages?: Iterable<number>): void {
    if (this.destroyed) {
      return;
    }
    if (pages === undefined) {
      this.pageFboPool.invalidateAll();
    } else {
      this.pageFboPool.invalidatePages(pages);
    }
  }

  resize(width: number, height: number): void {
    if (this.destroyed) {
      return;
    }
    this.canvas.width = width;
    this.canvas.height = height;
    this.gl.viewport(0, 0, width, height);
    this.fitFrame();
  }

  /** Gives the frame texture the canvas's size, when that changed. */
  private fitFrame(targetWidth?: number, targetHeight?: number): void {
    const { gl } = this;
    const width = Math.max(1, targetWidth ?? this.canvas.width);
    const height = Math.max(1, targetHeight ?? this.canvas.height);
    if (this.frame === null || (width === this.frameWidth && height === this.frameHeight)) {
      return;
    }
    // Storage of a fixed size, with the mip levels up to the paper one, made anew on a resize:
    // always complete, so the copy reads it even in a frame that did not make the mipmaps.
    if (this.frameTexture !== null) {
      gl.deleteTexture(this.frameTexture);
    }
    this.paperLevel = Math.min(PAPER_LEVEL, Math.floor(Math.log2(Math.max(width, height))));
    this.frameTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.texStorage2D(gl.TEXTURE_2D, this.paperLevel + 1, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, this.paperLevel);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.frameTexture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.frameWidth = width;
    this.frameHeight = height;
  }

  private ensureFrameCapacity(minWidth: number, minHeight: number): void {
    if (minWidth > this.frameWidth || minHeight > this.frameHeight) {
      this.fitFrame(Math.max(this.frameWidth, minWidth), Math.max(this.frameHeight, minHeight));
    }
  }

  /** Copies one tile to the GPU. The array accepts both normal and shared buffers. */
  upload(layer: number, pixels: Uint8Array): void {
    if (this.destroyed) {
      return;
    }
    const { gl } = this;
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      0,
      0,
      layer,
      TILE_SIZE,
      TILE_SIZE,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels as Uint8Array<ArrayBuffer>,
    );
  }

  plate(x: number, y: number, width: number, height: number): void {
    this.push(x, y, width, height, 0, 0, 0, 0, -1);
  }

  tile(
    x: number,
    y: number,
    width: number,
    height: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    layer: number,
  ): void {
    this.push(x, y, width, height, u0, v0, u1, v1, layer);
  }

  private push(
    x: number,
    y: number,
    width: number,
    height: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    layer: number,
  ): void {
    if (this.quadCount >= MAX_QUADS) {
      this.droppedQuads++;
      return;
    }
    const at = this.quadCount++ * FLOATS_PER_QUAD;
    const quads = this.quads;
    quads[at] = x;
    quads[at + 1] = y;
    quads[at + 2] = width;
    quads[at + 3] = height;
    quads[at + 4] = u0;
    quads[at + 5] = v0;
    quads[at + 6] = u1;
    quads[at + 7] = v1;
    quads[at + 8] = layer;
  }

  /**
   * A mark over the pages: four corners in device pixels (top left, top right, bottom right,
   * bottom left), the color it has over light paper and the one over a dark page, each channel
   * from 0 to 1. Drawn after every tile of the frame.
   */
  mark(corners: ArrayLike<number>, light: ArrayLike<number>, dark: ArrayLike<number>): void {
    if (this.markCount >= MAX_MARKS) {
      this.droppedMarks++;
      return;
    }
    this.write(this.markCount++, corners, light, dark);
  }

  private write(index: number, corners: ArrayLike<number>, light: ArrayLike<number>, dark: ArrayLike<number>): void {
    const at = index * FLOATS_PER_MARK;
    for (let corner = 0; corner < 8; corner++) {
      this.marks[at + corner] = corners[corner];
    }
    for (let channel = 0; channel < 3; channel++) {
      this.marks[at + 8 + channel] = light[channel];
      this.marks[at + 11 + channel] = dark[channel];
    }
  }

  /**
   * Pixels of the last frame's tiles, without the marks over them: RGBA rows, top first, of the
   * box at `x`, `y` in device pixels of the canvas, clamped to it. Null when nothing is left of it.
   */
  readRegion(x: number, y: number, width: number, height: number): Uint8Array | null {
    if (this.destroyed) {
      return null;
    }
    const { gl } = this;
    if (this.frame === null) {
      return null;
    }
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.frameWidth, Math.ceil(x + width));
    const y1 = Math.min(this.frameHeight, Math.ceil(y + height));
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 1 || h < 1 || w !== Math.round(width) || h !== Math.round(height)) {
      // Partly off the canvas: a hash of part of it would say nothing about the whole.
      return null;
    }
    const upside = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    // The frame's rows go up from the bottom of the canvas.
    gl.readPixels(x0, this.frameHeight - y1, w, h, gl.RGBA, gl.UNSIGNED_BYTE, upside);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const rows = new Uint8Array(upside.length);
    const stride = w * 4;
    for (let row = 0; row < h; row++) {
      rows.set(upside.subarray((h - 1 - row) * stride, (h - row) * stride), row * stride);
    }
    return rows;
  }

  /**
   * Draws everything pushed since the last call: the tiles in the order pushed, into the frame
   * texture; then the copy of that texture to the screen and the marks over it.
   */
  flush(): void {
    if (this.destroyed) {
      return;
    }
    const { gl } = this;
    const width = this.canvas.width;
    const height = this.canvas.height;
    gl.viewport(0, 0, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.quadCount > 0) {
      gl.uniform2f(this.viewportUniform, width, height);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.quads, 0, this.quadCount * FLOATS_PER_QUAD);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.quadCount);
    }
    this.quadCount = 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (this.markProgram !== null) {
      this.write(0, [0, 0, width, 0, width, height, 0, height], COPY_LIGHT, COPY_DARK);
      if (this.markCount > 1) {
        // The paper the marks decide by; the copy alone changes nothing whatever it reads there.
        gl.activeTexture(gl.TEXTURE1);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.activeTexture(gl.TEXTURE0);
      }
      gl.useProgram(this.markProgram);
      gl.bindVertexArray(this.markVertexArray);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.markBuffer);
      gl.uniform2f(this.markViewportUniform, width, height);
      gl.uniform1f(this.markPaperLevelUniform, this.paperLevel);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.marks, 0, this.markCount * FLOATS_PER_MARK);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.markCount);
      gl.useProgram(this.tileProgram);
      gl.bindVertexArray(this.tileVertexArray);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.tileBuffer);
    }
    this.markCount = 1;
  }

  /**
   * Renders a single page (tiles + all `Annotator` highlights, underlines, boxes and strokes) into
   * the managed `PageFboPool` slot in local `[0, 0, width, height]` coordinates, extracts a safe
   * border `paperColor`, and restores `null` framebuffer + main viewport.
   */
  renderPageToFbo(
    slot: PageFboSlotId,
    pageIndex: number,
    pageRectCss: PageRectCss,
    dpr: number,
    drawTilesAndAnnotations: (sink: TileRenderer, width: number, height: number) => boolean | void,
    options?: {
      revisionKey?: string;
      nowMs?: number;
      skipIfCurrent?: boolean;
      preservePages?: ReadonlySet<number>;
    },
  ): PageFboSlot {
    if (this.destroyed) {
      throw new Error('TileRenderer has been destroyed');
    }
    const mainWidth = Math.max(1, this.canvas.width);
    const mainHeight = Math.max(1, this.canvas.height);

    return this.pageFboPool.renderPageToFbo(
      slot,
      pageIndex,
      pageRectCss,
      dpr,
      (ctx) => {
        const { gl } = this;
        this.quadCount = 0;
        this.markCount = 1;
        const hasTilePixels = drawTilesAndAnnotations(this, ctx.width, ctx.height);

        gl.useProgram(this.tileProgram);
        gl.bindVertexArray(this.tileVertexArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.tileBuffer);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tileTexture);

        if (this.markCount <= 1) {
          // Fast path when the page has no marks: draw tiles directly into `ctx.fbo`.
          if (this.quadCount > 0) {
            gl.uniform2f(this.viewportUniform, ctx.width, ctx.height);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.quads, 0, this.quadCount * FLOATS_PER_QUAD);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.quadCount);
          }
          this.quadCount = 0;
          this.markCount = 1;
          if (hasTilePixels === false) {
            return [this.paperColor[0], this.paperColor[1], this.paperColor[2]];
          }
          return sampleBorderPaperColor(gl, ctx.width, ctx.height, this.paperColor);
        }

        // Two-pass composition when the page has annotations: tiles into `this.frame`, mipmap for
        // adaptive light/dark highlighter blending, then copy + marks into `ctx.fbo`.
        this.ensureFrameCapacity(ctx.width, ctx.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
        gl.viewport(0, 0, ctx.width, ctx.height);
        gl.clearColor(this.paperColor[0], this.paperColor[1], this.paperColor[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (this.quadCount > 0) {
          gl.uniform2f(this.viewportUniform, ctx.width, ctx.height);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.quads, 0, this.quadCount * FLOATS_PER_QUAD);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.quadCount);
        }
        this.quadCount = 0;

        // Extract paper color from the raw tiles before marks near margins are blended over them.
        const paperColor = sampleBorderPaperColor(gl, ctx.width, ctx.height, this.paperColor);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.activeTexture(gl.TEXTURE0);

        gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.fbo);
        gl.viewport(0, 0, ctx.width, ctx.height);
        if (this.markProgram !== null) {
          this.write(
            0,
            [0, 0, ctx.width, 0, ctx.width, ctx.height, 0, ctx.height],
            COPY_LIGHT,
            COPY_DARK,
          );
          gl.useProgram(this.markProgram);
          gl.bindVertexArray(this.markVertexArray);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.markBuffer);
          gl.uniform2f(this.markViewportUniform, ctx.width, ctx.height);
          gl.uniform1f(this.markPaperLevelUniform, this.paperLevel);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.marks, 0, this.markCount * FLOATS_PER_MARK);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.markCount);
          gl.useProgram(this.tileProgram);
          gl.bindVertexArray(this.tileVertexArray);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.tileBuffer);
        }
        this.markCount = 1;
        return paperColor;
      },
      {
        revisionKey: options?.revisionKey,
        nowMs: options?.nowMs,
        skipIfCurrent: options?.skipIfCurrent,
        preservePages: options?.preservePages,
        initialPaperColor: this.paperColor,
        mainViewport: [0, 0, mainWidth, mainHeight],
        restoreClearColor: [
          this.backdropColor[0],
          this.backdropColor[1],
          this.backdropColor[2],
          1,
        ],
      },
    );
  }

  /**
   * Releases page FBO textures/framebuffers unused for `idleTimeoutMs` (`2000` ms by default) so
   * static reading holds `0 bytes` of FBO VRAM, and shrinks `frameTexture` back to canvas size if
   * an oversized page FBO had temporarily grown it.
   */
  releaseIdlePageFbos(nowMs: number, idleTimeoutMs = DEFAULT_PAGE_FBO_IDLE_MS): number {
    if (this.destroyed) {
      return 0;
    }
    const released = this.pageFboPool.releaseIdle(nowMs, idleTimeoutMs);
    const canvasW = Math.max(1, this.canvas.width);
    const canvasH = Math.max(1, this.canvas.height);
    if (
      this.pageFboPool.activeSlotCount === 0 &&
      (this.frameWidth !== canvasW || this.frameHeight !== canvasH)
    ) {
      this.fitFrame(canvasW, canvasH);
    }
    return released;
  }

  /**
   * Captures (or incrementally updates on mid-drag sharp-tile arrivals) offscreen page FBOs for
   * `currSpreadIndex` and `nextSpreadIndex`.
   */
  captureSpreadFbos(
    deps: Omit<SpreadFboCaptureDeps, 'renderer'>,
    currSpreadIndex: number,
    nextSpreadIndex?: number | null,
    options?: { overlay?: boolean; preservePages?: ReadonlySet<number> },
  ): CapturedSpreadFbos {
    return captureSpreadFbos({ ...deps, renderer: this }, currSpreadIndex, nextSpreadIndex, options);
  }

  /**
   * Draws one physical page-curl frame directly to the main canvas from `CapturedSpreadFbos` and
   * `CurlGeometry` (opaque base pass when `overlayOnly === false`, alpha-blended upper leaf when
   * `overlayOnly === true`), then restores the tile program and unit-0 texture array bindings.
   */
  renderCurlFrame(fbos: CapturedSpreadFbos, geometry: CurlGeometry, overlayOnly = false): void {
    if (this.destroyed || this.curlShader === null) {
      return;
    }
    this.quadCount = 0;
    this.markCount = 1;
    const width = Math.max(1, this.canvas.width);
    const height = Math.max(1, this.canvas.height);
    this.curlShader.draw(
      width,
      height,
      fbos,
      geometry,
      this.backdropColor,
      overlayOnly,
      this.paperColor,
    );

    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.tileTexture);
    gl.useProgram(this.tileProgram);
    gl.bindVertexArray(this.tileVertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tileBuffer);
  }

  /**
   * Explicitly deletes all GPU textures, buffers, vertex arrays, shader programs and framebuffers,
   * shrinks the `OffscreenCanvas` to `0x0`, and releases the WebGL2 context immediately without
   * triggering a spurious `webglcontextrestored` cycle.
   */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.contextListeners.abort();
    this.quadCount = 0;
    this.markCount = 1;

    this.pageFboPool.destroy();
    this.curlShader?.destroy();
    this.curlShader = null;

    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.useProgram(null);

    if (this.tileTexture !== null) {
      gl.deleteTexture(this.tileTexture);
      this.tileTexture = null;
    }
    if (this.frameTexture !== null) {
      gl.deleteTexture(this.frameTexture);
      this.frameTexture = null;
    }
    if (this.frame !== null) {
      gl.deleteFramebuffer(this.frame);
      this.frame = null;
    }
    if (this.tileBuffer !== null) {
      gl.deleteBuffer(this.tileBuffer);
      this.tileBuffer = null;
    }
    if (this.tileVertexArray !== null) {
      gl.deleteVertexArray(this.tileVertexArray);
      this.tileVertexArray = null;
    }
    if (this.markBuffer !== null) {
      gl.deleteBuffer(this.markBuffer);
      this.markBuffer = null;
    }
    if (this.markVertexArray !== null) {
      gl.deleteVertexArray(this.markVertexArray);
      this.markVertexArray = null;
    }
    if (this.tileProgram !== null) {
      gl.deleteProgram(this.tileProgram);
      this.tileProgram = null;
    }
    if (this.markProgram !== null) {
      gl.deleteProgram(this.markProgram);
      this.markProgram = null;
    }
    this.viewportUniform = null;
    this.paperUniform = null;
    this.colorFilterUniform = null;
    this.pageContrastUniform = null;
    this.scanGammaUniform = null;
    this.markViewportUniform = null;
    this.markPaperLevelUniform = null;
    this.markColorFilterUniform = null;
    this.frameWidth = 0;
    this.frameHeight = 0;

    this.canvas.width = 0;
    this.canvas.height = 0;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function compileShader(gl: WebGL2RenderingContext, type: GLenum, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) {
    throw new Error('could not create a shader');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader failed to compile: ${info}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram();
  if (program === null) {
    throw new Error('could not create a shader program');
  }
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertex);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragment);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.detachShader(program, vs);
  gl.detachShader(program, fs);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`shader program failed to link: ${info}`);
  }
  return program;
}
