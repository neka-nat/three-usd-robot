/**
 * Resolves `UsdShade` material bindings to flat PBR parameters.
 *
 * Follows a prim's (or an ancestor's) `material:binding` to a `Material`, picks
 * its surface `Shader`, and reads the constants, texture references and
 * per-texel adjustments that the mesh binder turns into a three material.
 * Three kinds of shader resolve here:
 *
 * - Omniverse MDL materials (`MdlBinding.ts`, M20 / M29 / M39);
 * - `UsdPreviewSurface`, with constant inputs or a connected `UsdUVTexture`
 *   network;
 * - MaterialX networks authored in UsdShade (M21):
 *   `ND_standard_surface_surfaceshader` has a dedicated reader (see
 *   `MaterialXBinding.ts`), while the `ND_Usd*` compatibility nodes share
 *   `UsdPreviewSurface` input names and reuse those reads.
 *
 * Assets often author the same look for several renderers. Omniverse draws the
 * MDL one, so that is read first unless {@link SurfacePreference} says
 * otherwise; an MDL material that cannot be read falls back to the others.
 */

import { AssetPath, type Vec2, type Vec3 } from "../parser/ast.js";
import type { Prim } from "../usd/Prim.js";
import type { Stage } from "../usd/Stage.js";
import type { MdlModuleProvider } from "../usd/mdl/parseMdl.js";
import {
  MTLX_STANDARD_SURFACE,
  MTLX_USD_PREVIEW_SURFACE,
  readStandardSurface,
} from "./MaterialXBinding.js";
import { isReadableMdl, readMdlShaderSource, readMdlSurface } from "./MdlBinding.js";
import { colorSpaceOf, diagonal, resolvedAsset, setColorMap } from "./textureValues.js";
import type { UvProjection } from "./uvProjection.js";

/** `UsdUVTexture` wrap mode for one axis (`black` ≈ clamp; three has no border). */
export type TextureWrap = "repeat" | "clamp" | "mirror" | "black";

/** A transform of the UV coordinates feeding a texture. */
export type TextureTransform = {
  /** UV offset, applied last. */
  translation?: Vec2;
  /** Degrees about the origin: `UsdTransform2d` turns the coordinates counter-clockwise. */
  rotation?: number;
  /** UV tiling. */
  scale?: Vec2;
  /**
   * `UsdTransform2d` scales, then rotates. `"mdl"` marks OmniPBR's
   * `texture_rotate`, which turns the coordinates clockwise and then scales
   * them (M39); only set when there is a rotation.
   */
  convention?: "mdl";
};

/** A resolved texture reference plus its `UsdUVTexture` sampler/transform state. */
export type ResolvedTexture = {
  /** Authored asset path of the image. */
  path: string;
  /**
   * Where the path points from the layer (or `.mdl` module) that authored it
   * (M39). Absent on stages opened without composition.
   */
  resolvedPath?: string;
  wrapS?: TextureWrap;
  wrapT?: TextureWrap;
  /** `UsdTransform2d` on the `st` input (or MDL texture placement), if any. */
  transform?: TextureTransform;
  /** `inputs:scale` — multiplies the sampled value. */
  scale?: [number, number, number, number];
  /** `inputs:bias` — added to the sampled value. */
  bias?: [number, number, number, number];
  /**
   * UV-set (primvar) name the texture reads, resolved through the `inputs:st`
   * connection to a `UsdPrimvarReader_float2.inputs:varname`. Absent ⇒ `"st"`.
   */
  uvSet?: string;
  /**
   * Direct UV channel index (MaterialX `ND_texcoord_*.inputs:index`, M21).
   * Beats `uvSet`; channel N is the mesh's N-th UV set in `meshUvSetNames`
   * order (`st` first, extras sorted).
   */
  uvChannel?: number;
  /**
   * `inputs:sourceColorSpace`, or the file input's `colorSpace` metadata —
   * overrides the per-channel colorspace default.
   */
  sourceColorSpace?: "raw" | "sRGB" | "auto";
  /**
   * Which output the consuming input connects to (`outputs:r` → `"r"`, …).
   * three.js samples fixed channels (roughness = G, metalness = B, ao = R);
   * the mesh binder redirects the others in the shader (M39).
   */
  outputChannel?: "r" | "g" | "b" | "a" | "rgb";
};

/** Per-texel color arithmetic, applied before the material's `tint` (M39). */
export type ColorTransform = {
  /** Row-major 3 × 3; every row plus its offset sums to 1 (white stays white). */
  matrix: number[];
  offset: Vec3;
};

/** A paint layer of a {@link ColorMask}, relative to `tint` (or `color` without a map). */
export type PaintLayer = {
  color: Vec3;
  /** The layer shows the color map multiplied by `color`; otherwise `color` alone. */
  textured: boolean;
};

/** Regions painted by the channels of a mask texture (Unreal exports, M39). */
export type ColorMask = {
  texture: ResolvedTexture;
  base: PaintLayer;
  /** Mixed over `base` in r, g, b, a order. */
  layers: Partial<Record<"r" | "g" | "b" | "a", PaintLayer>>;
};

/**
 * What a surface is made of, as NVIDIA SimReady assets state it for sensors
 * (`omni:simready:nonvisual:*`): `base` such as `"aluminum"` or `"plastic"`,
 * `coating` such as `"paint"`, `attributes` such as `"emissive"` (M43).
 */
export type SimReadyMaterial = { base?: string; coating?: string; attributes?: string[] };

export type ResolvedMaterial = {
  /** Name of the bound `Material` prim, for round-tripping and debugging. */
  name?: string;
  /** Kept as `material.userData.simready`. */
  simready?: SimReadyMaterial;
  color?: Vec3;
  opacity?: number;
  metalness?: number;
  roughness?: number;
  emissiveColor?: Vec3;
  /**
   * `inputs:opacityThreshold`. When `> 0`, opacity is a binary mask (alpha
   * clip / cutout); when `0`/absent, sub-unit opacity blends translucently.
   */
  opacityThreshold?: number;
  /** `inputs:ior` — promotes the three material to `MeshPhysicalMaterial`. */
  ior?: number;
  /** `inputs:clearcoat` (physical promotion). */
  clearcoat?: number;
  /** `inputs:clearcoatRoughness` (physical promotion). */
  clearcoatRoughness?: number;
  /** `inputs:specularColor`, only when `inputs:useSpecularWorkflow = 1`. */
  specularColor?: Vec3;
  /** Multiplies the emissive color; a radiance in nits when {@link emissivePhotometric}. */
  emissiveIntensity?: number;
  /** OmniGlass — `1` marks a transmissive dielectric (physical promotion, M20). */
  transmission?: number;
  /** OmniGlass `inputs:depth` — refraction volume thickness (scene units, M20). */
  thickness?: number;
  /** Diffuse/albedo texture, if any. */
  colorTexture?: ResolvedTexture;
  /** Opacity / alpha texture (may be the same image as `colorTexture`). */
  opacityTexture?: ResolvedTexture;
  /** Tangent-space normal map, if any. */
  normalTexture?: ResolvedTexture;
  /** Roughness map, if any. */
  roughnessTexture?: ResolvedTexture;
  /** Metallic map, if any. */
  metalnessTexture?: ResolvedTexture;
  /**
   * Values that a black and a white texel of the roughness / metallic map stand
   * for, when not 0 and 1 (M39) — OmniPBR mixes the map over a constant,
   * Unreal materials remap it.
   */
  roughnessRange?: [number, number];
  metalnessRange?: [number, number];
  /** Ambient-occlusion map, if any. */
  occlusionTexture?: ResolvedTexture;
  /** Emissive map, if any. */
  emissiveTexture?: ResolvedTexture;
  /** Desaturation, offset or channel mixing of the color map (M39). */
  colorTransform?: ColorTransform;
  /** Regions of the surface painted in other colors (M39). */
  colorMask?: ColorMask;
  /** OmniPBR_ClearCoat `clearcoat_normalmap_texture` (physical promotion, M20). */
  clearcoatNormalTexture?: ResolvedTexture;
  /**
   * Multiplier on the sampled base color: the color of a white texel, e.g.
   * OmniPBR's `(albedo_brightness + albedo_add) × diffuse_tint` (M29).
   */
  tint?: Vec3;
  /**
   * OmniPBR `specular_level`: the weight of a layer reflecting 8 % head-on
   * (see `ior`). Absent at 0.5, which equals three's default of 4 %
   * (physical promotion, M29).
   */
  specularIntensity?: number;
  /**
   * Tangent-space normal strength and sign: OmniPBR `bump_factor` ×
   * `flip_tangent_u` / `flip_tangent_v`. OmniPBR defaults to DirectX normal
   * maps (`flip_tangent_v = true`) while three expects OpenGL ones, so the
   * default lands as `[1, -1]` (M29).
   */
  normalScale?: [number, number];
  /** OmniPBR `detail_normalmap_texture`, blended over the normal map (M39). */
  detailNormalTexture?: ResolvedTexture;
  /** `detail_bump_factor` × `flip_tangent_*`, as {@link normalScale}. */
  detailNormalScale?: [number, number];
  /** OmniPBR_ClearCoat `clearcoat_bump_factor` × `flip_tangent_*` (M29). */
  clearcoatNormalScale?: [number, number];
  /**
   * Strength of the occlusion map on diffuse lighting: OmniPBR
   * `ao_to_diffuse` (its default `0` leaves the AO map unused — Omniverse
   * computes AO at render time instead; M29).
   */
  occlusionStrength?: number;
  /**
   * True when `emissiveIntensity` is a photometric radiance (Omniverse MDL
   * emission, nits) that must follow the stage's light calibration
   * (`lightIntensityScale`) rather than stay a unitless multiplier (M29).
   */
  emissivePhotometric?: boolean;
  /** The material itself draws both faces (Unreal `two_sided`, M39). */
  doubleSided?: boolean;
  /**
   * OmniPBR `project_uvw`: the textures are cast on the surface from six sides,
   * in object or world space, instead of following a UV set (M42).
   */
  projection?: UvProjection;
};

/** UsdPreviewSurface spec fallbacks (`roughness` 0.5, `metallic` 0). */
const PREVIEW_SURFACE_DEFAULT_ROUGHNESS = 0.5;
const PREVIEW_SURFACE_DEFAULT_METALLIC = 0;

/**
 * Which surface output of a material to read when it has several (M39):
 * `"mdl"` follows Omniverse, `"preview"` the renderer-independent
 * `outputs:surface` (usually a `UsdPreviewSurface`).
 */
export type SurfacePreference = "mdl" | "preview";

const SURFACE_OUTPUTS: Record<SurfacePreference, string[]> = {
  mdl: ["outputs:mdl:surface", "outputs:surface", "outputs:mtlx:surface"],
  preview: ["outputs:surface", "outputs:mdl:surface", "outputs:mtlx:surface"],
};

export type ResolveMaterialOptions = {
  /** Parsed `.mdl` modules for MDL family detection and value fallback (M20). */
  mdl?: MdlModuleProvider;
  /** Surface output to read first (default `"mdl"`, M39). */
  surfacePreference?: SurfacePreference;
  /** Receives diagnostics (unknown MDL material families). */
  onWarn?: (message: string) => void;
  /**
   * Results by material path, so meshes sharing a material resolve (and
   * report) it once. Only valid while the stage does not change.
   */
  cache?: Map<string, ResolvedMaterial | undefined>;
};

/** Resolve the bound material's flat parameters for `prim`, or `undefined`. */
export function resolveBoundMaterial(
  stage: Stage,
  prim: Prim,
  options: ResolveMaterialOptions = {},
): ResolvedMaterial | undefined {
  const material = boundMaterial(stage, prim);
  if (!material) return undefined;
  const { cache } = options;
  const path = material.GetPath();
  if (cache?.has(path)) return cache.get(path);
  const resolved = resolveMaterial(material, options);
  cache?.set(path, resolved);
  return resolved;
}

function resolveMaterial(
  material: Prim,
  options: ResolveMaterialOptions,
): ResolvedMaterial | undefined {
  const warn = (message: string) => options.onWarn?.(`${material.GetPath()}: ${message}`);
  const shaders = surfaceShaders(material, options.surfacePreference);
  for (const [index, shader] of shaders.entries()) {
    const mdl = readMdlShaderSource(shader, options.mdl);
    // An MDL material we cannot read has better alternatives than a guess.
    if (mdl && index < shaders.length - 1 && !isReadableMdl(shader, mdl)) continue;
    const result: ResolvedMaterial = { name: material.GetName() };
    const simready = readSimReadyMaterial(material);
    if (simready) result.simready = simready;
    if (mdl) {
      readMdlSurface(shader, mdl, result, warn);
      return result;
    }
    const infoId = shader.GetAttribute("info:id").Get();
    if (infoId === MTLX_STANDARD_SURFACE) {
      readStandardSurface(shader, result, options.onWarn);
      return result;
    }
    if (
      typeof infoId === "string" &&
      infoId.startsWith("ND_") &&
      infoId !== MTLX_USD_PREVIEW_SURFACE
    ) {
      warn(
        `unknown MaterialX surface shader "${infoId}"; applying the best-effort UsdPreviewSurface mapping`,
      );
    }
    readPreviewSurface(shader, result);
    return result;
  }
  return undefined;
}

function readSimReadyMaterial(material: Prim): SimReadyMaterial | undefined {
  const value = (name: string) => material.GetAttribute(`omni:simready:nonvisual:${name}`).Get();
  const result: SimReadyMaterial = {};
  for (const name of ["base", "coating"] as const) {
    const token = value(name);
    if (typeof token === "string" && token !== "none") result[name] = token;
  }
  const attributes = [value("attributes")].flat();
  const tokens = attributes.filter((a): a is string => typeof a === "string" && a !== "none");
  if (tokens.length > 0) result.attributes = tokens;
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * `UsdPreviewSurface` inputs, constant or connected to `UsdUVTexture`s. A
 * connection replaces the input's own value.
 */
function readPreviewSurface(shader: Prim, result: ResolvedMaterial): void {
  const number = (name: string) => {
    const v = shader.GetAttribute(`inputs:${name}`).Get();
    return typeof v === "number" ? v : undefined;
  };
  const color = (name: string) => numArray(shader, `inputs:${name}`, 3) as Vec3 | undefined;

  // `base_color` is the usual name in other surface models read as a best effort.
  const diffuse = color("diffuseColor") ?? color("base_color") ?? color("baseColor");
  if (diffuse) result.color = diffuse;
  const diffuseTexture = connectedTexture(shader, "diffuseColor");
  if (diffuseTexture) {
    const [r, g, b] = diffuseTexture.scale ?? [1, 1, 1];
    const [x, y, z] = diffuseTexture.bias ?? [0, 0, 0];
    setColorMap(result, diffuseTexture, diagonal([r, g, b]), [x, y, z]);
  }

  const opacityTexture = connectedTexture(shader, "opacity");
  const opacity = number("opacity");
  if (opacityTexture) result.opacityTexture = opacityTexture;
  else if (opacity !== undefined) result.opacity = opacity;
  const opacityThreshold = number("opacityThreshold");
  if (opacityThreshold !== undefined) result.opacityThreshold = opacityThreshold;

  // Unauthored constants fall back to the spec's defaults.
  const infoId = shader.GetAttribute("info:id").Get();
  const isPreviewSurface = infoId === "UsdPreviewSurface" || infoId === MTLX_USD_PREVIEW_SURFACE;
  for (const [channel, name, fallback] of [
    ["roughness", "roughness", PREVIEW_SURFACE_DEFAULT_ROUGHNESS],
    ["metalness", "metallic", PREVIEW_SURFACE_DEFAULT_METALLIC],
  ] as const) {
    const texture = connectedTexture(shader, name);
    const constant = number(name);
    if (texture) {
      result[`${channel}Texture`] = texture;
      const range = scalarRange(texture);
      if (range) result[`${channel}Range`] = range;
    } else if (constant !== undefined) {
      result[channel] = constant;
    } else if (isPreviewSurface) {
      result[channel] = fallback;
    }
  }

  const normal = connectedTexture(shader, "normal");
  if (normal) result.normalTexture = normal;
  const occlusion = connectedTexture(shader, "occlusion");
  if (occlusion) result.occlusionTexture = occlusion;

  const emissiveTexture = connectedTexture(shader, "emissiveColor");
  const emissive = color("emissiveColor");
  if (emissiveTexture) {
    const [r, g, b] = emissiveTexture.scale ?? [1, 1, 1];
    result.emissiveTexture = emissiveTexture;
    result.emissiveColor = [r, g, b];
  } else if (emissive) {
    result.emissiveColor = emissive;
  }

  // Physical inputs — their presence promotes the three material from
  // Standard to Physical.
  const ior = number("ior");
  if (ior !== undefined) result.ior = ior;
  const clearcoat = number("clearcoat");
  if (clearcoat !== undefined) result.clearcoat = clearcoat;
  const clearcoatRoughness = number("clearcoatRoughness");
  if (clearcoatRoughness !== undefined) result.clearcoatRoughness = clearcoatRoughness;
  if (number("useSpecularWorkflow") === 1) {
    const specular = color("specularColor");
    if (specular) result.specularColor = specular;
  }
}

/** The range `texel × scale + bias` runs through on the connected channel. */
function scalarRange({
  scale,
  bias,
  outputChannel,
}: ResolvedTexture): [number, number] | undefined {
  if (!scale && !bias) return undefined;
  const index = Math.max("rgba".indexOf(outputChannel ?? "r"), 0);
  const low = bias?.[index] ?? 0;
  const high = low + (scale?.[index] ?? 1);
  return low === 0 && high === 1 ? undefined : [low, high];
}

/**
 * The `Shader` prim driving `prim`'s bound material surface, or `undefined`:
 * the first surface output in {@link SurfacePreference} order that is
 * connected. Exposed for custom material factories (M22) that need the raw
 * shader network rather than the flattened parameters.
 */
export function findBoundSurfaceShader(
  stage: Stage,
  prim: Prim,
  options: Pick<ResolveMaterialOptions, "surfacePreference"> = {},
): Prim | undefined {
  const material = boundMaterial(stage, prim);
  return material && surfaceShaders(material, options.surfacePreference)[0];
}

/**
 * The `UsdUVTexture` connected to an input: path, sampler / transform state and
 * the connected output channel.
 */
function connectedTexture(shader: Prim, input: string): ResolvedTexture | undefined {
  const conn = shader.GetAttribute(`inputs:${input}`).GetConnections()[0];
  const texPrim = conn && shader.GetStage().GetPrimAtPath(conn.split(".")[0] as string);
  if (!texPrim) return undefined;
  const file = texPrim.GetAttribute("inputs:file").Get();
  if (!(file instanceof AssetPath) || !file.path) return undefined;
  const texture = readUvTexture(texPrim, file);
  const channel = outputChannelOf(conn);
  if (channel) texture.outputChannel = channel;
  return texture;
}

/** The `outputs:*` suffix of a connection path, normalized to a channel tag. */
function outputChannelOf(connection: string): ResolvedTexture["outputChannel"] | undefined {
  const m = /\.outputs:(\w+)$/.exec(connection);
  switch (m?.[1]) {
    case "r":
    case "g":
    case "b":
    case "a":
      return m[1];
    case "rgb":
    case "rgba":
      return "rgb";
    default:
      return undefined;
  }
}

const WRAP_VALUES = new Set(["repeat", "clamp", "mirror", "black"]);

/** Read a `UsdUVTexture` prim's wrap modes, scale/bias, colorspace, and `st` chain. */
function readUvTexture(texPrim: Prim, file: AssetPath): ResolvedTexture {
  const tex = resolvedAsset(file);

  const wrapS = texPrim.GetAttribute("inputs:wrapS").Get();
  if (typeof wrapS === "string" && WRAP_VALUES.has(wrapS)) tex.wrapS = wrapS as TextureWrap;
  const wrapT = texPrim.GetAttribute("inputs:wrapT").Get();
  if (typeof wrapT === "string" && WRAP_VALUES.has(wrapT)) tex.wrapT = wrapT as TextureWrap;

  const scale = numArray(texPrim, "inputs:scale", 4);
  if (scale) tex.scale = scale as [number, number, number, number];
  const bias = numArray(texPrim, "inputs:bias", 4);
  if (bias) tex.bias = bias as [number, number, number, number];

  const sourceColorSpace = texPrim.GetAttribute("inputs:sourceColorSpace").Get();
  if (sourceColorSpace === "raw" || sourceColorSpace === "sRGB" || sourceColorSpace === "auto") {
    tex.sourceColorSpace = sourceColorSpace;
  } else {
    const colorSpace = colorSpaceOf(texPrim.GetAttribute("inputs:file"));
    if (colorSpace) tex.sourceColorSpace = colorSpace;
  }

  const st = readStChain(texPrim);
  if (st.transform) tex.transform = st.transform;
  if (st.uvSet) tex.uvSet = st.uvSet;
  return tex;
}

/** Follow a shader input's connection to its source prim. */
function connectedPrim(prim: Prim, input: string): Prim | null {
  const conn = prim.GetAttribute(input).GetConnections()[0];
  if (!conn) return null;
  return prim.GetStage().GetPrimAtPath(conn.split(".")[0] as string);
}

// The MaterialX `ND_Usd*` compatibility nodes mirror the native node inputs.
const TRANSFORM2D_IDS = new Set(["UsdTransform2d", "ND_UsdTransform2d"]);
const PRIMVAR_READER_IDS = new Set(["UsdPrimvarReader_float2", "ND_UsdPrimvarReader_vector2"]);

/**
 * Walk the `inputs:st` chain: an optional `UsdTransform2d` (translate /
 * rotate / scale) feeding from a `UsdPrimvarReader_float2`, whose
 * `inputs:varname` names the UV set the texture samples.
 */
function readStChain(texPrim: Prim): { transform?: TextureTransform; uvSet?: string } {
  const out: { transform?: TextureTransform; uvSet?: string } = {};
  let node = connectedPrim(texPrim, "inputs:st");
  if (node && TRANSFORM2D_IDS.has(node.GetAttribute("info:id").Get() as string)) {
    const transform: TextureTransform = {};
    const translation = numArray(node, "inputs:translation", 2);
    if (translation) transform.translation = translation as Vec2;
    const scale = numArray(node, "inputs:scale", 2);
    if (scale) transform.scale = scale as Vec2;
    const rotation = node.GetAttribute("inputs:rotation").Get();
    if (typeof rotation === "number") transform.rotation = rotation;
    if (Object.keys(transform).length > 0) out.transform = transform;
    node = connectedPrim(node, "inputs:in");
  }
  if (node && PRIMVAR_READER_IDS.has(node.GetAttribute("info:id").Get() as string)) {
    const varname = node.GetAttribute("inputs:varname").Get();
    if (typeof varname === "string" && varname.length > 0) out.uvSet = varname;
  }
  return out;
}

/** Read a numeric attribute as a fixed-length array, or `undefined`. */
function numArray(prim: Prim, name: string, length: number): number[] | undefined {
  const v = prim.GetAttribute(name).Get();
  if (Array.isArray(v) && v.length >= length && v.every((n) => typeof n === "number")) {
    return (v as number[]).slice(0, length);
  }
  return undefined;
}

function boundMaterial(stage: Stage, prim: Prim): Prim | undefined {
  const path = findBinding(prim);
  return (path && stage.GetPrimAtPath(path)) || undefined;
}

/**
 * Resolve the bound material path for `prim` (UsdShade semantics, preview
 * rendering): at each prim, `material:binding:preview` beats the all-purpose
 * `material:binding`. Walking rootward, the nearest binding wins — unless an
 * ancestor authors `bindMaterialAs = "strongerThanDescendants"`, which
 * overrides everything below it (topmost such binding is final).
 */
function findBinding(prim: Prim): string | undefined {
  let chosen: string | undefined;
  let p: Prim | null = prim;
  while (p) {
    for (const name of ["material:binding:preview", "material:binding"]) {
      const rel = p.GetRelationship(name);
      const target = rel.GetTargets()[0];
      if (!target) continue;
      const stronger = rel.GetMetadata("bindMaterialAs") === "strongerThanDescendants";
      if (chosen === undefined || stronger) chosen = target;
      break; // preview found — don't let the all-purpose binding of the same prim override
    }
    p = p.GetParent();
  }
  return chosen;
}

/** Shaders connected to the material's surface outputs, in order of preference. */
function surfaceShaders(material: Prim, preference: SurfacePreference = "mdl"): Prim[] {
  const shaders = new Map<string, Prim>();
  for (const out of SURFACE_OUTPUTS[preference]) {
    const conn = material.GetAttribute(out).GetConnections()[0];
    const shader = conn && material.GetStage().GetPrimAtPath(conn.split(".")[0] as string);
    if (shader) shaders.set(shader.GetPath(), shader);
  }
  if (shaders.size > 0) return [...shaders.values()];
  // Fallback: the first child Shader prim.
  const child = material.GetChildren().find((c) => c.GetTypeName() === "Shader");
  return child ? [child] : [];
}
