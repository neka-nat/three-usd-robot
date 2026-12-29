/**
 * Reads Omniverse MDL shaders into flat PBR parameters (M20, M29, M39).
 *
 * A shader names its material through `info:mdl:sourceAsset` /
 * `:subIdentifier`. The known families — `OmniPBR` (and derivatives such as
 * `OmniPBR_Opacity`), `OmniPBR_ClearCoat`, `OmniGlass`, a constants subset of
 * `OmniSurface(Lite)` — are read by parameter name, following what the
 * official modules compute; materials exported from Unreal are read from the
 * arithmetic in their module (`unrealMaterial.ts`). Values come from the
 * authored USD inputs first, then the module's wrapper arguments, then its
 * declaration defaults. No BSDF is executed.
 */

import { AssetPath, type Vec2, type Vec3 } from "../parser/ast.js";
import { joinPosix } from "../usd/AssetResolver.js";
import type { Prim } from "../usd/Prim.js";
import {
  type MdlMaterialDecl,
  type MdlModuleProvider,
  type MdlTextureValue,
  type MdlValue,
  isMdlTexture,
} from "../usd/mdl/parseMdl.js";
import {
  type TexelChannel,
  UNREAL_EMISSION,
  type UnrealColor,
  type UnrealLayer,
  type UnrealParameter,
  type UnrealScalar,
  type UnrealTexture,
  isUnrealMaterial,
  readUnrealSurface,
} from "../usd/mdl/unrealMaterial.js";
import type { PaintLayer, ResolvedMaterial, ResolvedTexture } from "./MaterialBinding.js";
import { surfaceKindOfName } from "./surfaceKind.js";
import { colorSpaceOf, diagonal, resolvedAsset, setColorMap } from "./textureValues.js";

/** Omniverse MDL material family driving the family-specific parameter reads. */
type OmniMdlFamily = "pbr" | "clearcoat" | "glass" | "surface";

function classifyOmniMdl(name: string | undefined): OmniMdlFamily | undefined {
  if (!name) return undefined;
  if (name.startsWith("OmniGlass")) return "glass";
  if (name.startsWith("OmniPBR_ClearCoat")) return "clearcoat";
  if (name.startsWith("OmniPBR")) return "pbr"; // OmniPBR_Opacity & co. fall back here
  if (name.startsWith("OmniSurface")) return "surface";
  return undefined;
}

export type MdlShaderSource = {
  /** Authored `info:mdl:sourceAsset` path; empty for a shader without one. */
  assetPath: string;
  /** Material name inside the module (`subIdentifier`, else the file stem). */
  id: string;
  family?: OmniMdlFamily;
  /** The module's declaration of this material, when it could be loaded. */
  decl?: MdlMaterialDecl;
};

/**
 * Identify an MDL shader, or `undefined` for any other kind. A wrapper
 * declaration (`export material X(*) = OmniPBR(...)`) also resolves the family
 * through its base material. Shaders that carry OmniPBR's inputs without
 * naming a module count as an unknown MDL material.
 */
export function readMdlShaderSource(
  shader: Prim,
  provider: MdlModuleProvider | undefined,
): MdlShaderSource | undefined {
  const asset = shader.GetAttribute("info:mdl:sourceAsset").Get();
  if (!(asset instanceof AssetPath) || !asset.path) {
    const id = shader.GetAttribute("info:id").Get();
    const loose: MdlShaderSource = { assetPath: "", id: typeof id === "string" ? id : "" };
    return isReadableMdl(shader, loose) ? loose : undefined;
  }
  const sub = shader.GetAttribute("info:mdl:sourceAsset:subIdentifier").Get();
  const stem = (asset.path.split("/").pop() ?? "").replace(/\.mdl$/i, "");
  const id = typeof sub === "string" && sub.length > 0 ? sub : stem;
  const decl = provider?.(asset.path, asset.resolvedPath)?.materials.get(id);
  const family = classifyOmniMdl(decl?.base) ?? classifyOmniMdl(id) ?? classifyOmniMdl(stem);
  return {
    assetPath: asset.path,
    id,
    ...(family ? { family } : {}),
    ...(decl ? { decl } : {}),
  };
}

/** Inputs that identify a renamed or derived OmniPBR. */
const OMNI_PBR_INPUTS = [
  "diffuse_color_constant",
  "diffuse_texture",
  "reflection_roughness_constant",
  "reflectionroughness_texture",
  "ORM_texture",
];

/**
 * True when the material can be read rather than guessed: a known family, an
 * Unreal export, or a module with OmniPBR's own parameters.
 */
export function isReadableMdl(shader: Prim, source: MdlShaderSource): boolean {
  if (source.family || isUnrealMaterial(source.decl)) return true;
  const values = valuesOf(shader, source);
  return OMNI_PBR_INPUTS.some(
    (name) => authored(values, name) !== undefined || values.mdl?.has(name),
  );
}

/**
 * Read an MDL shader into `result`. Materials that {@link isReadableMdl}
 * rejects get the OmniPBR mapping as a best effort, with a diagnostic.
 */
export function readMdlSurface(
  shader: Prim,
  source: MdlShaderSource,
  result: ResolvedMaterial,
  warn: (message: string) => void,
): void {
  const values = valuesOf(shader, source);
  if (source.decl && isUnrealMaterial(source.decl)) {
    readUnreal(values, source.decl, result);
  } else {
    switch (source.family) {
      case "glass":
        readOmniGlass(values, result);
        break;
      case "surface":
        readOmniSurface(values, result);
        break;
      case "clearcoat":
        readOmniPbr(values, source, result, warn);
        readOmniClearCoat(values, result);
        break;
      default:
        if (!source.family && source.assetPath) {
          warn(
            `unknown MDL material "${source.id}" (${source.assetPath}); applying the best-effort OmniPBR mapping`,
          );
        }
        readOmniPbr(values, source, result, warn);
    }
    if (svBoolean(values, "project_uvw") === true) {
      result.projection = svBoolean(values, "world_or_object") === true ? "world" : "object";
    }
  }
  // Every Omniverse MDL family authors emission in photometric units (M29).
  if (result.emissiveIntensity !== undefined) result.emissivePhotometric = true;
}

/**
 * MDL states the emission of a surface as the light that leaves it (lux) unless
 * the material says otherwise; spread over the hemisphere, 1/π of it is the
 * radiance three expects.
 */
const NITS_PER_LUX = 1 / Math.PI;

// --- OmniPBR -------------------------------------------------------------------

/** OmniPBR declaration defaults that matter when an asset authors nothing (M29). */
const OMNI_PBR_DEFAULT_COLOR: Vec3 = [0.2, 0.2, 0.2];
const OMNI_PBR_DEFAULT_ROUGHNESS = 0.5;
const OMNI_PBR_DEFAULT_METALLIC = 0;
const OMNI_PBR_DEFAULT_EMISSIVE: Vec3 = [1, 0.1, 0.1];
const OMNI_PBR_DEFAULT_EMISSIVE_INTENSITY = 40; // lux
const OMNI_PBR_DEFAULT_DETAIL_BUMP = 0.3;

/** Rec. 709 weights, as MDL's `math::luminance`. */
const LUMA: Vec3 = [0.2126, 0.7152, 0.0722];

/** `opacity_mode` / `cutout_opacity_mono_source`: `base::mono_mode` 0…3. */
const MONO_ALPHA = 0;

/**
 * `OmniPBR` as its module computes it (M29, M39):
 *
 * - **Base color** — a texture gets `× albedo_brightness + albedo_add` and
 *   `albedo_desaturation`; the constant gets none of them. Both are multiplied
 *   by `diffuse_tint`.
 * - **Roughness / metallic** — `lerp(constant, map, influence)`, and the
 *   influence defaults to 0: a map alone does nothing in Omniverse. Separate
 *   maps are read from R, a packed `ORM_texture` from G and B.
 * - **Emission / opacity** only with `enable_emission` / `enable_opacity`.
 * - **Specular** — `specular_level` weights a layer of 8 % reflectance.
 * - **Normal maps** are DirectX style unless `flip_tangent_v` is off, with a
 *   detail map blended on top.
 * - `ao_to_diffuse` weights the AO map; its default 0 leaves the map unused
 *   (Omniverse traces ambient occlusion instead).
 *
 * An unknown material read this way keeps what it authors: its switches and
 * map weights count as on, and nothing but its own color replaces the mesh's
 * `displayColor`.
 */
function readOmniPbr(
  sv: ShaderValues,
  source: MdlShaderSource,
  result: ResolvedMaterial,
  warn: (message: string) => void,
): void {
  const known = source.family !== undefined;
  const number = (name: string, fallback: number) => svNumber(sv, name) ?? fallback;
  const enabled = (name: string) => svBoolean(sv, name) ?? !known;
  const weight = (name: string) => number(name, known ? 0 : 1);

  // Base color.
  const tint = svColor(sv, "diffuse_tint") ?? [1, 1, 1];
  const color =
    (known
      ? svColor(sv, "diffuse_color_constant")
      : firstColor(sv, ["diffuse_color_constant", "diffuseColor", "base_color", "baseColor"])) ??
    (known ? OMNI_PBR_DEFAULT_COLOR : undefined);
  if (color) result.color = [color[0] * tint[0], color[1] * tint[1], color[2] * tint[2]];
  const colorTexture = firstTexture(sv, ["diffuse_texture", "diffuse_color_texture"]);
  if (colorTexture) {
    const brightness = number("albedo_brightness", 1);
    const add = number("albedo_add", 0);
    const desaturation = number("albedo_desaturation", 0);
    const matrix = tint.flatMap((t, row) =>
      LUMA.map((luma, column) => {
        const saturated = row === column ? 1 - desaturation : 0;
        return t * brightness * (saturated + desaturation * luma);
      }),
    );
    setColorMap(result, colorTexture, matrix, [tint[0] * add, tint[1] * add, tint[2] * add]);
  }

  // Roughness and metallic.
  const orm =
    svBoolean(sv, "enable_ORM_texture") === true ? mdlTexture(sv, "ORM_texture") : undefined;
  const constants = {
    roughness: number("reflection_roughness_constant", OMNI_PBR_DEFAULT_ROUGHNESS),
    metalness: number("metallic_constant", OMNI_PBR_DEFAULT_METALLIC),
  };
  if (!known) {
    constants.roughness = svNumber(sv, "roughness") ?? constants.roughness;
    constants.metalness =
      svNumber(sv, "metallic") ?? (isNamedMetal(source) ? 1 : constants.metalness);
  }
  const mapped = (
    channel: "roughness" | "metalness",
    texture: ResolvedTexture | undefined,
    influence: string,
  ) => {
    setInfluencedMap(result, channel, constants[channel], texture, weight(influence));
    if (texture && weight(influence) <= 0) {
      warn(
        `${influence} is 0 (the OmniPBR default), so the ${channel} map is unused — Omniverse ignores it too`,
      );
    }
  };
  mapped(
    "roughness",
    orm
      ? { ...orm, outputChannel: "g" }
      : channelTexture(sv, ["reflectionroughness_texture", "roughness_texture"], "r"),
    "reflection_roughness_texture_influence",
  );
  mapped(
    "metalness",
    orm ? { ...orm, outputChannel: "b" } : channelTexture(sv, ["metallic_texture"], "r"),
    "metallic_texture_influence",
  );

  // Ambient occlusion.
  const occlusion = orm
    ? ({ ...orm, outputChannel: "r" } as const)
    : channelTexture(sv, ["ao_texture", "occlusion_texture"], "r");
  const aoToDiffuse = weight("ao_to_diffuse");
  if (occlusion && aoToDiffuse > 0) {
    result.occlusionTexture = occlusion;
    result.occlusionStrength = Math.min(aoToDiffuse, 1);
  }

  // Emission: a color texture replaces the color, a mask multiplies it.
  const emissive = svColor(sv, "emissive_color") ?? (known ? OMNI_PBR_DEFAULT_EMISSIVE : undefined);
  const emissiveTexture = mdlTexture(sv, "emissive_color_texture");
  if (enabled("enable_emission") && (emissive || emissiveTexture)) {
    const mask = mdlTexture(sv, "emissive_mask_texture");
    result.emissiveColor = emissiveTexture ? [1, 1, 1] : (emissive ?? [1, 1, 1]);
    const intensity = svNumber(sv, "emissive_intensity");
    if (intensity !== undefined || known) {
      result.emissiveIntensity = (intensity ?? OMNI_PBR_DEFAULT_EMISSIVE_INTENSITY) * NITS_PER_LUX;
    }
    const map = emissiveTexture ?? mask;
    if (map) result.emissiveTexture = map;
    if (emissiveTexture && mask) {
      warn("emissive_mask_texture is ignored beside emissive_color_texture");
    }
  }

  // Opacity.
  const hasOpacity = !known || (source.decl?.base ?? source.id).startsWith("OmniPBR_Opacity");
  if (svBoolean(sv, "enable_opacity") ?? hasOpacity) {
    const texture = enabled("enable_opacity_texture")
      ? firstTexture(sv, ["opacity_texture", "opacity_color_texture"])
      : undefined;
    if (texture) {
      const mode = svNumber(sv, "opacity_mode");
      result.opacityTexture =
        !known && mode === undefined
          ? texture
          : { ...texture, outputChannel: mode === MONO_ALPHA ? "a" : "rgb" };
    } else {
      const opacity = firstNumber(sv, ["opacity_constant", ...(known ? [] : ["opacity"])]);
      if (opacity !== undefined) result.opacity = opacity;
    }
    const threshold = svNumber(sv, "opacity_threshold");
    if (threshold !== undefined) result.opacityThreshold = threshold;
  }

  setSpecularLevel(result, number("specular_level", 0.5));

  // Normal maps.
  const normal = firstTexture(sv, ["normalmap_texture", "normal_texture", "normal_map_texture"]);
  const detail = mdlTexture(sv, "detail_normalmap_texture", "detail_texture");
  if (normal) {
    result.normalTexture = normal;
    result.normalScale = normalScaleOf(sv, number("bump_factor", 1));
  }
  if (detail) {
    const scale = normalScaleOf(sv, number("detail_bump_factor", OMNI_PBR_DEFAULT_DETAIL_BUMP));
    if (normal) {
      result.detailNormalTexture = detail;
      result.detailNormalScale = scale;
    } else {
      result.normalTexture = detail;
      result.normalScale = scale;
    }
  }
}

/**
 * Library modules such as `Stainless_Steel_Brushed.mdl` are metal throughout
 * and have no parameter to say so (M43).
 */
function isNamedMetal({ id, assetPath }: MdlShaderSource): boolean {
  return surfaceKindOfName(`${id} ${assetPath.split("/").pop()}`) === "metal";
}

/** `lerp(constant, map, influence)` as the range a texel of 0…1 runs through. */
function setInfluencedMap(
  result: ResolvedMaterial,
  channel: "roughness" | "metalness",
  constant: number,
  texture: ResolvedTexture | undefined,
  influence: number,
): void {
  if (!texture || influence <= 0) {
    result[channel] = constant;
    return;
  }
  result[`${channel}Texture`] = texture;
  if (influence >= 1) return;
  // The constant stays for viewers without the map.
  result[channel] = constant;
  const low = constant * (1 - influence);
  result[`${channel}Range`] = [low, low + influence];
}

/**
 * MDL's base materials put `level` × a layer reflecting 8 % head-on and
 * everything at grazing angles over the diffuse. 0.5 is three's own 4 %;
 * other levels need an index of refraction that reflects 8 % at weight 1.
 */
function setSpecularLevel(result: ResolvedMaterial, level: number): void {
  if (Math.abs(level - 0.5) < 1e-6) return;
  result.specularIntensity = Math.min(Math.max(level, 0), 1);
  result.ior = IOR_OF_8_PERCENT;
}
const IOR_OF_8_PERCENT = (1 + Math.sqrt(0.08)) / (1 - Math.sqrt(0.08));

function normalScaleOf(sv: ShaderValues, strength: number): [number, number] {
  const flipU = svBoolean(sv, "flip_tangent_u") ?? false;
  const flipV = svBoolean(sv, "flip_tangent_v") ?? true;
  return [flipU ? -strength : strength, flipV ? -strength : strength];
}

/** `OmniPBR_ClearCoat` — OmniPBR plus a lacquer layer, off until enabled. */
function readOmniClearCoat(sv: ShaderValues, result: ResolvedMaterial): void {
  if (svBoolean(sv, "enable_clearcoat") !== true) return;
  result.clearcoat = svNumber(sv, "clearcoat_weight") ?? 1;
  const roughness = svNumber(sv, "clearcoat_reflection_roughness");
  if (roughness !== undefined) result.clearcoatRoughness = roughness;
  const tint = svColor(sv, "clearcoat_tint");
  if (tint) {
    const tinted = (c: Vec3): Vec3 => [c[0] * tint[0], c[1] * tint[1], c[2] * tint[2]];
    if (result.color) result.color = tinted(result.color);
    if (result.colorTexture) result.tint = tinted(result.tint ?? [1, 1, 1]);
  }
  const normal = mdlTexture(sv, "clearcoat_normalmap_texture", "clearcoat_texture");
  if (normal) {
    result.clearcoatNormalTexture = normal;
    result.clearcoatNormalScale = normalScaleOf(sv, svNumber(sv, "clearcoat_bump_factor") ?? 1);
  }
}

// --- OmniGlass / OmniSurface -----------------------------------------------------

/**
 * `OmniGlass` — a transmissive dielectric. The declaration defaults
 * (`glass_ior` 1.491, smooth, colorless) are baked in, so an input-less glass
 * shader still reads as glass instead of the gray mesh fallback.
 */
function readOmniGlass(sv: ShaderValues, result: ResolvedMaterial): void {
  result.transmission = 1;
  result.metalness = 0;
  result.color = svColor(sv, "glass_color") ?? [1, 1, 1];
  const colorTexture = mdlTexture(sv, "glass_color_texture");
  if (colorTexture) result.colorTexture = colorTexture;
  result.ior = svNumber(sv, "glass_ior") ?? 1.491;
  setInfluencedMap(
    result,
    "roughness",
    svNumber(sv, "frosting_roughness") ?? 0,
    channelTexture(sv, ["roughness_texture"], "r"),
    svNumber(sv, "roughness_texture_influence") ?? 1,
  );
  const depth = svNumber(sv, "depth");
  if (svBoolean(sv, "thin_walled") !== true && depth !== undefined) result.thickness = depth;
  const normal = mdlTexture(sv, "normal_map_texture");
  if (normal) {
    result.normalTexture = normal;
    result.normalScale = normalScaleOf(sv, svNumber(sv, "normal_map_strength") ?? 1);
  }
  const cutout = svNumber(sv, "cutout_opacity");
  if (cutout !== undefined && cutout < 1 && svBoolean(sv, "enable_opacity") === true) {
    result.opacity = cutout;
  }
}

/**
 * `OmniSurface` / `OmniSurfaceLite` — constants-only subset of the ~100-input
 * Standard-Surface-style material. Texture-driven inputs are shader-graph
 * connections in real assets and stay out of scope; unsupported inputs are
 * ignored.
 */
function readOmniSurface(sv: ShaderValues, result: ResolvedMaterial): void {
  const color = svColor(sv, "diffuse_reflection_color");
  if (color) result.color = color;
  const metalness = svNumber(sv, "metalness");
  if (metalness !== undefined) result.metalness = metalness;
  const roughness = svNumber(sv, "specular_reflection_roughness");
  if (roughness !== undefined) result.roughness = roughness;
  const ior = svNumber(sv, "specular_reflection_ior");
  if (ior !== undefined) result.ior = ior;
  const coat = svNumber(sv, "coat_weight");
  if (coat !== undefined && coat > 0) {
    result.clearcoat = coat;
    const coatRoughness = svNumber(sv, "coat_roughness");
    if (coatRoughness !== undefined) result.clearcoatRoughness = coatRoughness;
  }
  const emissionWeight = svNumber(sv, "emission_weight");
  const emissionColor = svColor(sv, "emission_color");
  if (emissionWeight !== undefined && emissionWeight > 0 && emissionColor) {
    result.emissiveColor = emissionColor;
    const nits = authored(sv, "emission_mode") === "emission_nt";
    result.emissiveIntensity =
      emissionWeight * (svNumber(sv, "emission_intensity") ?? 1) * (nits ? 1 : NITS_PER_LUX);
  }
  if (svBoolean(sv, "enable_opacity") === true) {
    const opacity = svNumber(sv, "geometry_opacity");
    if (opacity !== undefined) result.opacity = opacity;
  }
}

// --- Unreal exports ----------------------------------------------------------------

/** A material exported from Unreal, read from its module's arithmetic (M39). */
function readUnreal(sv: ShaderValues, decl: MdlMaterialDecl, result: ResolvedMaterial): void {
  const surface = readUnrealSurface(decl, (name) => unrealParameter(sv, name));
  if (!surface) return;

  if (surface.baseColor) setUnrealColor(result, surface.baseColor);
  if (surface.roughness) setUnrealScalar(result, "roughness", surface.roughness);
  if (surface.metallic) setUnrealScalar(result, "metalness", surface.metallic);
  if (surface.specular && !surface.specular.map) {
    setSpecularLevel(result, surface.specular.value);
  }

  const { emissive, opacity, normal } = surface;
  if (emissive) setUnrealEmission(result, emissive);

  if (opacity?.map) {
    const { source, channel, range, cutoff } = opacity.map;
    if (range[1] > range[0]) {
      result.opacityTexture = unrealTexture(source, channel);
      result.opacity = Math.min(range[1], 1);
      if (cutoff !== undefined) result.opacityThreshold = cutoff;
    }
  } else if (opacity && opacity.value < 1) {
    result.opacity = Math.max(opacity.value, 0);
  }

  if (normal) {
    result.normalTexture = unrealTexture(normal.source);
    result.normalScale = [normal.strength[0], -normal.strength[1]];
  }
  if (surface.twoSided) result.doubleSided = true;
}

function setUnrealEmission(result: ResolvedMaterial, { value, map, mask }: UnrealColor): void {
  const glow = mask ? brightest(mask) : value;
  const peak = Math.max(...glow);
  if (!(peak > 0)) return;
  result.emissiveColor = [glow[0] / peak, glow[1] / peak, glow[2] / peak];
  result.emissiveIntensity = peak * UNREAL_EMISSION * NITS_PER_LUX;
  // One map fits: where it glows matters more than its color there.
  if (mask) {
    const channel = CHANNELS.find((c) => mask.layers[c]);
    result.emissiveTexture = unrealTexture(mask.source, channel);
  } else if (map?.offset.every((v) => v === 0)) {
    const used = CHANNELS.slice(0, 3).filter((_, c) =>
      [0, 3, 6].some((row) => map.matrix[row + c] !== 0),
    );
    result.emissiveTexture = unrealTexture(map.source, used.length === 1 ? used[0] : undefined);
  }
}

const CHANNELS: readonly TexelChannel[] = ["r", "g", "b", "a"];

/** The value in effect for a module parameter: authored on the shader, else its default. */
function unrealParameter(sv: ShaderValues, name: string): UnrealParameter | undefined {
  const declared = sv.mdl?.get(name);
  const value = authored(sv, name);
  if (value instanceof AssetPath) {
    if (!value.path) return undefined;
    const colorSpace =
      colorSpaceOf(sv.shader.GetAttribute(`inputs:${name}`)) ??
      (isMdlTexture(declared) ? declared.sourceColorSpace : undefined);
    const texture: MdlTextureValue = { assetPath: value.path };
    if (value.resolvedPath !== undefined) texture.resolvedPath = value.resolvedPath;
    if (colorSpace === "raw" || colorSpace === "sRGB") texture.sourceColorSpace = colorSpace;
    return texture;
  }
  return numbersOf(value) ?? (isMdlTexture(declared) ? declared : numbersOf(declared));
}

function numbersOf(value: unknown): number[] | undefined {
  if (typeof value === "number") return [value];
  if (typeof value === "boolean") return [value ? 1 : 0];
  return Array.isArray(value) && value.every((v) => typeof v === "number") ? value : undefined;
}

function unrealTexture(
  { texture, scale, offset, uvSet }: UnrealTexture,
  outputChannel?: TexelChannel,
): ResolvedTexture {
  const resolved: ResolvedTexture = { path: texture.assetPath };
  if (texture.resolvedPath !== undefined) resolved.resolvedPath = texture.resolvedPath;
  if (texture.sourceColorSpace) resolved.sourceColorSpace = texture.sourceColorSpace;
  if (scale[0] !== 1 || scale[1] !== 1 || offset[0] !== 0 || offset[1] !== 0) {
    resolved.transform = { scale, translation: offset };
  }
  if (uvSet > 0) resolved.uvChannel = uvSet;
  if (outputChannel) resolved.outputChannel = outputChannel;
  return resolved;
}

function setUnrealScalar(
  result: ResolvedMaterial,
  channel: "roughness" | "metalness",
  { value, map }: UnrealScalar,
): void {
  if (!map) {
    result[channel] = Math.min(Math.max(value, 0), 1);
    return;
  }
  result[`${channel}Texture`] = unrealTexture(map.source, map.channel);
  if (map.range[0] !== 0 || map.range[1] !== 1) result[`${channel}Range`] = map.range;
}

function setUnrealColor(result: ResolvedMaterial, { value, map, mask }: UnrealColor): void {
  if (!mask) {
    if (map) setColorMap(result, unrealTexture(map.source), map.matrix, map.offset);
    else result.color = value;
    return;
  }
  const paint = brightest(mask);
  const relative = ({ color, textured }: UnrealLayer): PaintLayer => ({
    color: color.map((v, i) => (paint[i] ? v / paint[i] : 0)) as Vec3,
    textured,
  });
  if (map) setColorMap(result, unrealTexture(map.source), diagonal(paint), [0, 0, 0]);
  else result.color = paint;
  result.colorMask = {
    texture: unrealTexture(mask.source),
    base: relative(mask.base),
    layers: Object.fromEntries(
      Object.entries(mask.layers).map(([channel, layer]) => [channel, relative(layer)]),
    ),
  };
}

/** The brightest value of each component over all layers. */
function brightest({ base, layers }: NonNullable<UnrealColor["mask"]>): Vec3 {
  const colors = [base, ...Object.values(layers)].map((layer) => layer.color);
  return [0, 1, 2].map((i) => Math.max(...colors.map((c) => c[i] ?? 0))) as Vec3;
}

// --- parameter access ----------------------------------------------------------------

/**
 * Shader parameter view (M20): each accessor tries the authored USD input
 * (`inputs:<name>`) first, then the merged `.mdl` declaration values.
 */
type ShaderValues = {
  shader: Prim;
  mdl?: ReadonlyMap<string, MdlValue>;
  /** Authored module path — anchors module-relative texture paths. */
  mdlAssetPath: string;
};

function valuesOf(shader: Prim, { assetPath, decl }: MdlShaderSource): ShaderValues {
  const values: ShaderValues = { shader, mdlAssetPath: assetPath };
  // Wrapper args beat the declaration's own defaults.
  if (decl) values.mdl = new Map([...decl.defaults, ...decl.args]);
  return values;
}

function authored(sv: ShaderValues, name: string): unknown {
  return sv.shader.GetAttribute(`inputs:${name}`).Get();
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function asVec(v: unknown, length: number): number[] | undefined {
  if (Array.isArray(v) && v.length >= length && v.every((n) => typeof n === "number")) {
    return (v as number[]).slice(0, length);
  }
  return undefined;
}

function svNumber(sv: ShaderValues, name: string): number | undefined {
  return asNumber(authored(sv, name)) ?? asNumber(sv.mdl?.get(name));
}

function svBoolean(sv: ShaderValues, name: string): boolean | undefined {
  return asBoolean(authored(sv, name)) ?? asBoolean(sv.mdl?.get(name));
}

function svColor(sv: ShaderValues, name: string): Vec3 | undefined {
  return (asVec(authored(sv, name), 3) ?? asVec(sv.mdl?.get(name), 3)) as Vec3 | undefined;
}

function svVec2(sv: ShaderValues, name: string): Vec2 | undefined {
  return (asVec(authored(sv, name), 2) ?? asVec(sv.mdl?.get(name), 2)) as Vec2 | undefined;
}

/** First authored value across `names`, then the first `.mdl` value. */
function firstNumber(sv: ShaderValues, names: string[]): number | undefined {
  const values = [...names.map((n) => authored(sv, n)), ...names.map((n) => sv.mdl?.get(n))];
  return values.find((v): v is number => typeof v === "number");
}

function firstColor(sv: ShaderValues, names: string[]): Vec3 | undefined {
  const values = [...names.map((n) => authored(sv, n)), ...names.map((n) => sv.mdl?.get(n))];
  for (const value of values) {
    const color = asVec(value, 3);
    if (color) return color as Vec3;
  }
  return undefined;
}

function firstTexture(sv: ShaderValues, names: string[]): ResolvedTexture | undefined {
  for (const name of names) {
    const texture = mdlTexture(sv, name);
    if (texture) return texture;
  }
  return undefined;
}

function channelTexture(
  sv: ShaderValues,
  names: string[],
  outputChannel: "r" | "g" | "b",
): ResolvedTexture | undefined {
  const texture = firstTexture(sv, names);
  return texture && { ...texture, outputChannel };
}

/**
 * A texture parameter: the authored asset, else the module's literal. The
 * `<transform>_translate` / `_rotate` / `_scale` parameters place it.
 */
function mdlTexture(
  sv: ShaderValues,
  name: string,
  transform = "texture",
): ResolvedTexture | undefined {
  const value = authored(sv, name);
  let texture: ResolvedTexture;
  if (value instanceof AssetPath) {
    if (!value.path) return undefined; // an authored `@@` clears the module's texture
    texture = resolvedAsset(value);
    const colorSpace = colorSpaceOf(sv.shader.GetAttribute(`inputs:${name}`));
    if (colorSpace) texture.sourceColorSpace = colorSpace;
  } else {
    const literal = sv.mdl?.get(name);
    if (!isMdlTexture(literal)) return undefined;
    texture = { path: resolveMdlRelative(sv.mdlAssetPath, literal.assetPath) };
    if (literal.resolvedPath !== undefined) texture.resolvedPath = literal.resolvedPath;
    if (literal.sourceColorSpace) texture.sourceColorSpace = literal.sourceColorSpace;
  }
  const uvSpace = svNumber(sv, "uv_space_index");
  if (uvSpace) texture.uvChannel = uvSpace;

  const translation = svVec2(sv, `${transform}_translate`);
  const scale = svVec2(sv, `${transform}_scale`);
  const rotation = svNumber(sv, `${transform}_rotate`);
  if (translation || scale || rotation !== undefined) {
    texture.transform = {
      ...(translation ? { translation } : {}),
      ...(scale ? { scale } : {}),
      ...(rotation !== undefined ? { rotation } : {}),
      ...(rotation ? { convention: "mdl" as const } : {}),
    };
  }
  return texture;
}

/**
 * Texture paths inside a `.mdl` file are relative to the **module**, not the
 * USD layer — rebase them onto the module's authored path, so they still name
 * the file when the stage was opened without composition.
 */
function resolveMdlRelative(modulePath: string, path: string): string {
  if (path.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(path)) return path;
  // `joinPosix` would fold the `//` of a module referenced by URL.
  if (/^[a-z][a-z0-9+.-]*:/i.test(modulePath)) return path;
  return joinPosix(modulePath, path);
}
