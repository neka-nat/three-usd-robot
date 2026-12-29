/**
 * Reads the surface of Unreal-exported MDL modules (M39).
 *
 * The Omniverse connector for Unreal writes a material as one `let` block of
 * plain arithmetic feeding `::OmniUe4Base(base_color: …, roughness: …)` or
 * `::OmniUe4Translucent(…)`. Its parameter names are whatever the Unreal
 * artist typed (`Albedo`, `MergeMapInput`, `B_1`, …), so what a texture or a
 * number does can only be told from the output it ends up in. This module
 * evaluates that arithmetic for a few probe texels and describes each output
 * the way a PBR material can use it: a constant, or one texture with a linear
 * remap, plus an optional mask for painted regions.
 *
 * Only the `let` arithmetic is evaluated; no BSDF runs here. An output that
 * needs anything else (an unknown function, a missing texture) is left out.
 */

import type { MdlMaterialDecl, MdlTextureValue } from "./parseMdl.js";

type Vec = readonly number[];
type Rgb = [number, number, number];

/** A material parameter: a scalar / vector, or a texture. */
export type UnrealParameter = readonly number[] | MdlTextureValue;

/** A texture together with how the module samples it. */
export interface UnrealTexture {
  texture: MdlTextureValue;
  /** The module samples at `uv × scale + offset`. */
  scale: [number, number];
  offset: [number, number];
  /** Index of the UV set. */
  uvSet: number;
}

export type TexelChannel = "r" | "g" | "b" | "a";
const CHANNELS: readonly TexelChannel[] = ["r", "g", "b", "a"];

/** A scalar output: `value`, or a map whose channel runs from `range[0]` to `range[1]`. */
export interface UnrealScalar {
  value: number;
  map?: {
    source: UnrealTexture;
    channel: TexelChannel;
    range: [number, number];
    /** The output is a step: 0 below this texel value, 1 above it. */
    cutoff?: number;
  };
}

/** One paint layer: a flat color, or the color map multiplied by `color`. */
export interface UnrealLayer {
  color: Rgb;
  textured: boolean;
}

export interface UnrealColor {
  /** The constant, or the color of a white texel. */
  value: Rgb;
  /** `rgb = matrix · texel + offset` (row-major 3 × 3). */
  map?: { source: UnrealTexture; matrix: number[]; offset: Rgb };
  /** `base`, then each channel's layer mixed over it by the mask, in r, g, b, a order. */
  mask?: {
    source: UnrealTexture;
    base: UnrealLayer;
    layers: Partial<Record<TexelChannel, UnrealLayer>>;
  };
}

export interface UnrealSurface {
  baseColor?: UnrealColor;
  /** Before the exporter's fixed emission scale ({@link UNREAL_EMISSION}). */
  emissive?: UnrealColor;
  roughness?: UnrealScalar;
  metallic?: UnrealScalar;
  /** 0.5 is the 4 % dielectric, as in Unreal. */
  specular?: UnrealScalar;
  opacity?: UnrealScalar;
  /** Tangent-space map (DirectX green, like every Unreal export) and its strength. */
  normal?: { source: UnrealTexture; strength: [number, number] };
  twoSided: boolean;
  /** Exported from a translucent Unreal material: `opacity` blends. */
  translucent: boolean;
}

/** `emissive_multiplier()` of the exporter's base modules, 20 × 128, in lux. */
export const UNREAL_EMISSION = 2560;

/** True when a module declaration has the shape this reader understands. */
export function isUnrealMaterial(decl: MdlMaterialDecl | undefined): boolean {
  return decl?.let !== undefined && /^OmniUe4(Base|Translucent)$/.test(decl.base ?? "");
}

/**
 * Describe the surface of an Unreal-exported declaration. `parameter` returns
 * the value in effect for a parameter: the shader's authored input, else the
 * declaration default.
 */
export function readUnrealSurface(
  decl: MdlMaterialDecl,
  parameter: (name: string) => UnrealParameter | undefined,
): UnrealSurface | undefined {
  if (!isUnrealMaterial(decl)) return undefined;
  const probe = new Probe(programOf(decl), parameter);
  const surface: UnrealSurface = {
    twoSided: decl.args.get("two_sided") === true,
    translucent: decl.base === "OmniUe4Translucent",
  };
  const baseColor = probe.color("base_color");
  if (baseColor) surface.baseColor = baseColor;
  const emissive = probe.color("emissive_color");
  if (emissive) surface.emissive = emissive;
  for (const name of ["roughness", "metallic", "specular", "opacity"] as const) {
    const scalar = probe.scalar(name);
    if (scalar) surface[name] = scalar;
  }
  const normal = probe.normal("normal");
  if (normal) surface.normal = normal;
  return surface;
}

// --- probing ---------------------------------------------------------------

/** One texture lookup (or several with the same texture and coordinates). */
interface Site extends UnrealTexture {
  /** Texel used while another site is probed. */
  neutral: Vec;
}

const EPSILON = 1e-5;

class Probe {
  private readonly sites: Site[] = [];
  private readonly siteOf = new Map<object, Site>();

  constructor(
    private readonly program: Program,
    private readonly parameter: (name: string) => UnrealParameter | undefined,
  ) {
    this.discover();
  }

  /** Find every texture lookup and its UV transform by moving the coordinate. */
  private discover(): void {
    const byKey = new Map<string, Site>();
    for (const uvSet of [0, 1]) {
      const at = (uv: [number, number]) => this.record(uvSet, uv);
      const [origin, u, v] = [at([0, 0]), at([1, 0]), at([0, 1])];
      for (const [node, lookup] of origin) {
        const uAt = u.get(node)?.uv ?? lookup.uv;
        const vAt = v.get(node)?.uv ?? lookup.uv;
        const offset: [number, number] = [round(lookup.uv[0]), round(lookup.uv[1])];
        let scale: [number, number] = [
          round((uAt[0] ?? 0) - (lookup.uv[0] ?? 0)),
          round((vAt[1] ?? 0) - (lookup.uv[1] ?? 0)),
        ];
        const moves = scale[0] !== 0 || scale[1] !== 0;
        // Coordinates that follow neither UV set are projected from the
        // position; keep the mesh's own mapping for those.
        if (this.siteOf.has(node) && !moves) continue;
        if (!moves) scale = [1, 1];
        const texture = lookup.texture;
        const set = moves ? uvSet : 0;
        const key = [texture.resolvedPath ?? texture.assetPath, set, ...scale, ...offset].join("|");
        let site = byKey.get(key);
        if (!site) {
          site = { texture, scale, offset, uvSet: set, neutral: [0.5, 0.5, 0.5, 1] };
          byKey.set(key, site);
        }
        this.siteOf.set(node, site);
      }
    }
    this.sites.push(...new Set(this.siteOf.values()));
    // A flat normal texel is (0.5, 0.5, 1), and blends read its z.
    for (const site of this.sites) {
      if (this.effect("normal", site) > EPSILON) site.neutral = [0.5, 0.5, 1, 1];
    }
  }

  private record(
    uvSet: number,
    uv: [number, number],
  ): Map<object, { texture: MdlTextureValue; uv: Vec }> {
    const lookups = new Map<object, { texture: MdlTextureValue; uv: Vec }>();
    for (const output of this.program.outputs.keys()) {
      this.evaluate(output, { uvSet, uv }, (node, texture, at) => {
        lookups.set(node, { texture, uv: at });
        return [0.5, 0.5, 0.5, 1];
      });
    }
    return lookups;
  }

  /** An output's value, or `undefined` when it cannot be evaluated. */
  private evaluate(
    output: string,
    coordinate: Run["coordinate"],
    texel: Run["texel"],
  ): Vec | undefined {
    const expression = this.program.outputs.get(output);
    if (!expression) return undefined;
    try {
      const value = expression({
        coordinate,
        texel,
        parameter: this.parameter,
        locals: new Map(),
      });
      return isVec(value) && value.every(Number.isFinite) ? value : undefined;
    } catch (error) {
      if (error instanceof UnsupportedExpression) return undefined;
      throw error;
    }
  }

  /** An output with some sites pinned to given texels and the rest neutral. */
  private at(output: string, ...pinned: [Site, Vec][]): Vec | undefined {
    return this.evaluate(output, { uvSet: 0, uv: [0, 0] }, (node) => {
      const site = this.siteOf.get(node);
      for (const [candidate, texel] of pinned) if (candidate === site) return texel;
      return site?.neutral ?? [0.5, 0.5, 0.5, 1];
    });
  }

  /** How much an output moves between a black and a white texel of a site. */
  private effect(output: string, site: Site): number {
    let largest = 0;
    for (let c = 0; c < 4; c++) {
      const low = this.at(output, [site, replaced(site.neutral, c, 0)]);
      const high = this.at(output, [site, replaced(site.neutral, c, 1)]);
      if (low && high) largest = Math.max(largest, distance(low, high));
    }
    return largest;
  }

  private strongest(output: string, sites: Site[]): Site | undefined {
    let best: { site: Site; effect: number } | undefined;
    for (const site of sites) {
      const effect = this.effect(output, site);
      if (effect > EPSILON && effect > (best?.effect ?? 0)) best = { site, effect };
    }
    return best?.site;
  }

  scalar(output: string): UnrealScalar | undefined {
    const neutral = this.at(output)?.[0];
    if (neutral === undefined) return undefined;
    let best: { site: Site; c: number; range: [number, number] } | undefined;
    for (const site of this.sites) {
      for (let c = 0; c < 4; c++) {
        const low = this.at(output, [site, replaced(site.neutral, c, 0)])?.[0] ?? 0;
        const high = this.at(output, [site, replaced(site.neutral, c, 1)])?.[0] ?? 0;
        const span = Math.abs(high - low);
        if (span > EPSILON && (!best || span > Math.abs(best.range[1] - best.range[0]) + EPSILON)) {
          best = { site, c, range: [round(low), round(high)] };
        }
      }
    }
    if (!best) return { value: round(neutral) };
    const { site, c, range } = best;
    const map: NonNullable<UnrealScalar["map"]> = {
      source: textureOf(site),
      channel: CHANNELS[c]!,
      range,
    };
    const value = (x: number) => this.at(output, [site, replaced(site.neutral, c, x)])?.[0] ?? 0;
    // Masked Unreal materials compare the texel with their clip value.
    const isStep =
      output === "opacity" &&
      [0.25, 0.5, 0.75].every((x) => range.some((v) => Math.abs(value(x) - v) < EPSILON));
    if (isStep) {
      let [low, high] = [0, 1];
      for (let i = 0; i < 16; i++) {
        const middle = (low + high) / 2;
        if (Math.abs(value(middle) - range[0]) < EPSILON) low = middle;
        else high = middle;
      }
      map.cutoff = Math.round(high * 1e4) / 1e4;
    }
    return { value: range[1], map };
  }

  color(output: string): UnrealColor | undefined {
    const neutral = this.at(output);
    if (!neutral) return undefined;
    const used = this.sites.filter((site) => this.effect(output, site) > EPSILON);
    if (used.length === 0) return { value: rgb(neutral) };

    // Albedo is sRGB; a linear texture beside it selects paint regions.
    const colored = used.filter((site) => site.texture.sourceColorSpace !== "raw");
    const albedo = this.strongest(output, colored) ?? this.strongest(output, used)!;
    const others = used.filter(
      (site) => site !== albedo && site.texture.sourceColorSpace === "raw",
    );
    const mask = this.strongest(output, others);
    if (mask) return this.maskedColor(output, albedo, mask);

    const alphaMatters =
      distance(
        this.at(output, [albedo, [1, 1, 1, 0]]) ?? [],
        this.at(output, [albedo, ONE]) ?? [],
      ) > EPSILON;
    if (alphaMatters) return this.maskedColor(output, albedo, albedo);

    const offset = rgb(this.at(output, [albedo, [0, 0, 0, 1]]) ?? [0]);
    const columns = [0, 1, 2].map((c) => {
      const unit = [0, 0, 0, 1];
      unit[c] = 1;
      return rgb(this.at(output, [albedo, unit]) ?? [0]);
    });
    const matrix: number[] = [];
    for (let row = 0; row < 3; row++) {
      for (let c = 0; c < 3; c++) matrix.push(round(columns[c]![row]! - offset[row]!));
    }
    return {
      value: rgb(this.at(output, [albedo, ONE]) ?? [0]),
      map: { source: textureOf(albedo), matrix, offset },
    };
  }

  /** Read each mask channel as a paint layer over the unmasked base. */
  private maskedColor(output: string, albedo: Site, mask: Site): UnrealColor {
    const ownAlpha = mask === albedo;
    let textured = false;
    const layerAt = (selector: Vec): UnrealLayer => {
      const pick = (white: number): Rgb => {
        const texel = [white, white, white, 1];
        const value = ownAlpha
          ? this.at(output, [albedo, [white, white, white, selector[3] ?? 1]])
          : this.at(output, [albedo, texel], [mask, selector]);
        return rgb(value ?? [0]);
      };
      const [black, white] = [pick(0), pick(1)];
      if (distance(black, white) < EPSILON) return { color: white, textured: false };
      textured = true;
      return { color: white, textured: true };
    };
    const base = layerAt([0, 0, 0, 0]);
    const layers: Partial<Record<TexelChannel, UnrealLayer>> = {};
    const all = layerAt([1, 1, 1, 0]);
    const single = [0, 1, 2].map((c) => layerAt(replaced([0, 0, 0, 0], c, 1)));
    // `lerp(a, b, mask.rgb)` works per component; its masks are gray, so one
    // channel carries the whole selection.
    const perComponent =
      !ownAlpha &&
      single.every((layer, c) =>
        layer.color.every((v, i) => i === c || Math.abs(v - base.color[i]!) < EPSILON),
      ) &&
      !sameLayer(all, base);
    if (perComponent) {
      layers.r = all;
    } else if (!ownAlpha) {
      for (const [c, layer] of single.entries()) {
        if (!sameLayer(layer, base)) layers[CHANNELS[c]!] = layer;
      }
    }
    const alpha = layerAt([0, 0, 0, 1]);
    if (!sameLayer(alpha, base)) layers.a = alpha;

    const color: UnrealColor = {
      value: (Object.values(layers).at(-1) ?? base).color,
      mask: { source: textureOf(mask), base, layers },
    };
    if (textured) {
      color.map = {
        source: textureOf(albedo),
        matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        offset: [0, 0, 0],
      };
    }
    return color;
  }

  normal(output: string): UnrealSurface["normal"] {
    const site = this.strongest(output, this.sites);
    if (!site) return undefined;
    const x = this.at(output, [site, [1, 0.5, 1, 1]]);
    const y = this.at(output, [site, [0.5, 1, 1, 1]]);
    if (!x || !y) return undefined;
    return { source: textureOf(site), strength: [round(x[0] ?? 1), round(y[1] ?? 1)] };
  }
}

const ONE: Vec = [1, 1, 1, 1];

function textureOf(site: Site): UnrealTexture {
  return {
    texture: site.texture,
    scale: site.scale,
    offset: site.offset,
    uvSet: site.uvSet,
  };
}

function sameLayer(a: UnrealLayer, b: UnrealLayer): boolean {
  return a.textured === b.textured && distance(a.color, b.color) < EPSILON;
}

function replaced(texel: Vec, index: number, value: number): Vec {
  return texel.map((v, i) => (i === index ? value : v));
}

function distance(a: Vec, b: Vec): number {
  let largest = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    largest = Math.max(largest, Math.abs((a[i] ?? 0) - (b[i] ?? 0)));
  }
  return largest;
}

function rgb(v: Vec): Rgb {
  const at = (i: number) => round(v.length === 1 ? v[0]! : (v[i] ?? 0));
  return [at(0), at(1), at(2)];
}

/** Drop the noise of `1 - (1 - v)`. */
function round(v: number | undefined): number {
  return Math.round((v ?? 0) * 1e6) / 1e6;
}

// --- the `let` arithmetic ----------------------------------------------------

type Value = Vec | MdlTextureValue;

/** One evaluation of a module's outputs. */
interface Run {
  /** The texture coordinate of one UV set; the others read 0. */
  coordinate: { uvSet: number; uv: [number, number] };
  parameter: (name: string) => UnrealParameter | undefined;
  /** The texel a lookup returns; `node` identifies the lookup expression. */
  texel: (node: object, texture: MdlTextureValue, uv: Vec) => Vec;
  /** Values of the `let` variables, filled on demand. */
  locals: Map<string, Value | undefined>;
}

type Expression = (run: Run) => Value;
type Program = { outputs: Map<string, Expression> };

class UnsupportedExpression extends Error {}

const programs = new WeakMap<MdlMaterialDecl, Program>();

function programOf(decl: MdlMaterialDecl): Program {
  let program = programs.get(decl);
  if (!program) {
    const scope = new Scope(decl);
    const outputs = new Map<string, Expression>();
    for (const [name, source] of decl.let?.args ?? []) outputs.set(name, scope.lazy(source));
    program = { outputs };
    programs.set(decl, program);
  }
  return program;
}

/** Resolves the names of one `let` block. */
class Scope {
  private readonly compiled = new Map<string, Expression>();

  constructor(private readonly decl: MdlMaterialDecl) {}

  /** Compile on first use, so a construct outside the subset only fails what needs it. */
  lazy(source: string): Expression {
    let expression: Expression | undefined;
    return (run) => {
      expression ??= compile(source, this);
      return expression(run);
    };
  }

  variable(name: string): Expression {
    const source = this.decl.let?.locals.get(name);
    if (source === undefined) {
      return (run) => {
        const value = run.parameter(name);
        if (value === undefined) throw new UnsupportedExpression(name);
        return value;
      };
    }
    let expression = this.compiled.get(name);
    if (!expression) {
      expression = this.lazy(source);
      this.compiled.set(name, expression);
    }
    const compute = expression;
    return (run) => {
      if (!run.locals.has(name)) {
        run.locals.set(name, undefined); // a variable that needs itself has no value
        run.locals.set(name, compute(run));
      }
      const value = run.locals.get(name);
      if (value === undefined) throw new UnsupportedExpression(name);
      return value;
    };
  }

  /** The `texture_2d` literal of the block, which the module loader has located. */
  texture(assetPath: string, gamma: string): MdlTextureValue {
    const sourceColorSpace = gamma.includes("srgb")
      ? "sRGB"
      : gamma.includes("linear")
        ? "raw"
        : undefined;
    for (const texture of this.decl.let?.textures ?? []) {
      if (texture.assetPath === assetPath && texture.sourceColorSpace === sourceColorSpace) {
        return texture;
      }
    }
    return { assetPath, ...(sourceColorSpace ? { sourceColorSpace } : {}) };
  }
}

type Token = { kind: "number" | "name" | "string" | "operator"; text: string };

const TOKEN_RE =
  /\s*(?:((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[fFdD]?|((?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)|"((?:[^"\\]|\\.)*)"|(==|!=|<=|>=|&&|\|\||[-+*/<>?:(),.!]))/y;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  TOKEN_RE.lastIndex = 0;
  const end = source.trimEnd().length;
  while (TOKEN_RE.lastIndex < end) {
    const match = TOKEN_RE.exec(source);
    if (!match) throw new UnsupportedExpression(source);
    if (match[1] !== undefined) tokens.push({ kind: "number", text: match[1] });
    else if (match[2] !== undefined) tokens.push({ kind: "name", text: match[2] });
    else if (match[3] !== undefined) tokens.push({ kind: "string", text: match[3] });
    else tokens.push({ kind: "operator", text: match[4]! });
  }
  return tokens;
}

/** Binary operators by precedence, loosest first. */
const BINARY: readonly Record<string, (a: number, b: number) => number>[] = [
  { "||": (a, b) => (a || b ? 1 : 0) },
  { "&&": (a, b) => (a && b ? 1 : 0) },
  { "==": (a, b) => (a === b ? 1 : 0), "!=": (a, b) => (a !== b ? 1 : 0) },
  {
    "<": (a, b) => (a < b ? 1 : 0),
    ">": (a, b) => (a > b ? 1 : 0),
    "<=": (a, b) => (a <= b ? 1 : 0),
    ">=": (a, b) => (a >= b ? 1 : 0),
  },
  { "+": (a, b) => a + b, "-": (a, b) => a - b },
  { "*": (a, b) => a * b, "/": (a, b) => a / b },
];

/** Recursive-descent compiler for the expressions the exporter writes. */
function compile(source: string, scope: Scope): Expression {
  const tokens = tokenize(source);
  let position = 0;
  const peek = (text: string) =>
    tokens[position]?.kind === "operator" && tokens[position]?.text === text;
  const accept = (text: string) => {
    if (!peek(text)) return false;
    position++;
    return true;
  };
  const expect = (text: string) => {
    if (!accept(text)) throw new UnsupportedExpression(source);
  };

  const ternary = (): Expression => {
    const condition = binary(0);
    if (!accept("?")) return condition;
    const yes = ternary();
    expect(":");
    const no = ternary();
    return (run) => (vec(condition(run))[0] ? yes(run) : no(run));
  };

  const binary = (level: number): Expression => {
    const operators = BINARY[level];
    if (!operators) return unary();
    let left = binary(level + 1);
    for (;;) {
      const token = tokens[position];
      const apply = token?.kind === "operator" ? operators[token.text] : undefined;
      if (!apply) return left;
      position++;
      const a = left;
      const b = binary(level + 1);
      left = (run) => broadcast([vec(a(run)), vec(b(run))], ([x, y]) => apply(x!, y!));
    }
  };

  const unary = (): Expression => {
    if (accept("-")) {
      const operand = unary();
      return (run) => vec(operand(run)).map((v) => -v);
    }
    accept("+");
    return postfix();
  };

  const postfix = (): Expression => {
    let value = primary();
    while (accept(".")) {
      const member = tokens[position++]?.text ?? "";
      const picks = [...member].map((c) => {
        const index = "xyzw".includes(c) ? "xyzw".indexOf(c) : "rgba".indexOf(c);
        if (index < 0) throw new UnsupportedExpression(source);
        return index;
      });
      const inner = value;
      value = (run) => {
        const v = vec(inner(run));
        return picks.map((index) => v[index] ?? 0);
      };
    }
    return value;
  };

  const primary = (): Expression => {
    if (accept("(")) {
      const inner = ternary();
      expect(")");
      return inner;
    }
    const token = tokens[position++];
    if (token?.kind === "number") {
      const value = [Number(token.text)];
      return () => value;
    }
    if (token?.kind !== "name") throw new UnsupportedExpression(source);
    const name = token.text.split("::").pop()!;
    if (!accept("(")) {
      if (name === "true" || name === "false") return () => [name === "true" ? 1 : 0];
      // Enumerants such as `tex::wrap_repeat` only reach arguments we ignore.
      return token.text.includes("::") ? () => [0] : scope.variable(name);
    }
    if (name === "texture_2d") {
      const path = tokens[position]?.kind === "string" ? tokens[position++]!.text : "";
      const gamma = accept(",") ? (tokens[position++]?.text ?? "") : "";
      expect(")");
      const texture = scope.texture(path, gamma);
      return () => texture;
    }
    const args: Expression[] = [];
    while (!accept(")")) {
      args.push(ternary());
      if (!peek(")")) expect(",");
    }
    return call(name, args);
  };

  const expression = ternary();
  if (position !== tokens.length) throw new UnsupportedExpression(source);
  return expression;
}

function call(name: string, args: Expression[]): Expression {
  if (/^lookup_(float[234]?|color)$/.test(name)) {
    const node = {};
    return (run) => {
      const texture = textureArgument(args[0], run);
      const uv = args[1];
      if (!uv) throw new UnsupportedExpression(name);
      // MDL reads an invalid texture (here: a cube map) as black.
      return texture ? run.texel(node, texture, vec(uv(run))) : [0, 0, 0, 0];
    };
  }
  if (name === "texture_coordinate") {
    return (run) => {
      const index = args[0] ? vec(args[0](run))[0] : 0;
      const { uvSet, uv } = run.coordinate;
      return index === uvSet ? [uv[0], uv[1], 0] : [0, 0, 0];
    };
  }
  const apply = FUNCTIONS[name];
  if (!apply) throw new UnsupportedExpression(name);
  return (run) => apply(args.map((arg) => vec(arg(run))));
}

function textureArgument(argument: Expression | undefined, run: Run): MdlTextureValue | undefined {
  try {
    const value = argument?.(run);
    return value !== undefined && !isVec(value) ? value : undefined;
  } catch (error) {
    if (error instanceof UnsupportedExpression) return undefined;
    throw error;
  }
}

const vector = (size: number) => (args: Vec[]) => {
  const flat = args.flatMap((v) => [...v]);
  return flat.length === 1 ? new Array<number>(size).fill(flat[0]!) : flat.slice(0, size);
};
const each =
  (f: (...components: number[]) => number) =>
  (args: Vec[]): Vec =>
    broadcast(args, (components) => f(...(components as number[])));
const saturate = (v: number) => Math.min(Math.max(v, 0), 1);
const dot = (a: Vec, b: Vec) => a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);
const facing = () => [0, 0, 1];

/** `rotate_about_axis` returns the displacement, not the rotated point (as Unreal does). */
function rotationOffset(axisAngle: Vec, pivot: Vec, point: Vec): Vec {
  const [x = 0, y = 0, z = 0, angle = 0] = axisAngle;
  const v = point.map((p, i) => p - (pivot[i] ?? 0));
  const [vx = 0, vy = 0, vz = 0] = v;
  const cross = [y * vz - z * vy, z * vx - x * vz, x * vy - y * vx];
  const along = dot([x, y, z], v) * (1 - Math.cos(angle));
  return [x, y, z].map(
    (k, i) => v[i]! * (Math.cos(angle) - 1) + cross[i]! * Math.sin(angle) + k * along,
  );
}

/**
 * The functions the exporter emits, by their last `::` segment. View-,
 * position- and time-dependent ones answer for a point at the origin, seen
 * head-on at time 0, and `fresnel` is 0 in the exporter's own module.
 */
const FUNCTIONS: Record<string, (args: Vec[]) => Vec> = {
  float: vector(1),
  float2: vector(2),
  float3: vector(3),
  float4: vector(4),
  color: vector(3),
  lerp: each((a, b, t) => a + (b - a) * t),
  min: each(Math.min),
  max: each(Math.max),
  clamp: each((v, low, high) => Math.min(Math.max(v, low), high)),
  saturate: each(saturate),
  pow: each((base, exponent) => Math.max(base, 0) ** exponent),
  sqrt: each((v) => Math.sqrt(Math.max(v, 0))),
  abs: each(Math.abs),
  floor: each(Math.floor),
  ceil: each(Math.ceil),
  frac: each((v) => v - Math.floor(v)),
  sin: each(Math.sin),
  cos: each(Math.cos),
  exp: each(Math.exp),
  dot: ([a, b]) => [dot(a ?? [], b ?? [])],
  length: ([a]) => [Math.sqrt(dot(a ?? [], a ?? []))],
  normalize: ([a]) => {
    const length = Math.sqrt(dot(a ?? [], a ?? [])) || 1;
    return (a ?? []).map((v) => v / length);
  },
  unpack_normal_map: ([texel]) => {
    const [x, y] = [(texel?.[0] ?? 0.5) * 2 - 1, (texel?.[1] ?? 0.5) * 2 - 1];
    return [x, y, Math.sqrt(saturate(1 - x * x - y * y)), 1];
  },
  greyscale_texture_lookup: ([texel]) => new Array<number>(4).fill(texel?.[0] ?? 0),
  dither_temporalAA: ([threshold]) => threshold ?? [0.5],
  transform_vector_from_tangent_to_world: ([v]) => v ?? [0, 0, 1],
  transform_point: ([, , point]) => point ?? [0, 0, 0],
  position: () => [0, 0, 0],
  meters_per_scene_unit: () => [1],
  rotate_about_axis: ([axisAngle, pivot, point]) =>
    rotationOffset(axisAngle ?? [], pivot ?? [], point ?? []),
  fresnel: () => [0],
  camera_vector: facing,
  reflection_vector: facing,
  pixel_normal_world_space: facing,
  vertex_normal_world_space: facing,
  animation_time: () => [0],
};

/** Apply a function per component, repeating single-component arguments. */
function broadcast(args: Vec[], f: (components: (number | undefined)[]) => number): Vec {
  const size = Math.max(1, ...args.map((v) => v.length));
  return Array.from({ length: size }, (_, i) => f(args.map((v) => (v.length === 1 ? v[0] : v[i]))));
}

function isVec(value: Value): value is Vec {
  return Array.isArray(value);
}

function vec(value: Value): Vec {
  if (!isVec(value)) throw new UnsupportedExpression("a texture is not a number");
  return value;
}
