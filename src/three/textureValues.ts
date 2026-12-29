/** Small shared pieces of texture resolution (used by every surface reader). */

import type { AssetPath, Vec3 } from "../parser/ast.js";
import type { Attribute } from "../usd/Attribute.js";
import type { ResolvedMaterial, ResolvedTexture } from "./MaterialBinding.js";

/** A texture reference to an authored asset, with the location it resolved to. */
export function resolvedAsset(asset: AssetPath): ResolvedTexture {
  const texture: ResolvedTexture = { path: asset.path };
  if (asset.resolvedPath !== undefined) texture.resolvedPath = asset.resolvedPath;
  return texture;
}

/**
 * The `colorSpace` metadata of an asset attribute. `auto` and unknown names
 * leave the choice to the channel the texture feeds.
 */
export function colorSpaceOf(attribute: Attribute): ResolvedTexture["sourceColorSpace"] {
  const value = attribute.GetMetadata("colorSpace");
  if (typeof value !== "string") return undefined;
  if (/^(raw|data|identity|linear|lin_)/i.test(value)) return "raw";
  if (/^srgb/i.test(value)) return "sRGB";
  return undefined;
}

export function diagonal([x, y, z]: Vec3): number[] {
  return [x, 0, 0, 0, y, 0, 0, 0, z];
}

/**
 * Bind a color map with `rgb = matrix · texel + offset`. The brightest color it
 * can give (usually a white texel's) becomes the material's `tint`, which three
 * multiplies natively; what remains (an offset, mixed channels) is kept as
 * `colorTransform`.
 */
export function setColorMap(
  result: ResolvedMaterial,
  texture: ResolvedTexture,
  matrix: number[],
  offset: Vec3,
): void {
  result.colorTexture = texture;
  const row = (i: number) => matrix.slice(i * 3, i * 3 + 3);
  const peak = offset.map((o, i) =>
    Math.max(
      0,
      row(i).reduce((sum, v) => sum + Math.max(v, 0), o),
    ),
  ) as Vec3;
  if (peak.some((v) => Math.abs(v - 1) > 1e-6)) result.tint = peak;
  const plain =
    offset.every((v) => Math.abs(v) < 1e-6) &&
    matrix.every((v, i) => i % 4 === 0 || Math.abs(v) < 1e-6);
  if (plain) return;
  const relative = (v: number, i: number) => (peak[i] ? v / peak[i] : 0);
  result.colorTransform = {
    matrix: matrix.map((v, i) => relative(v, Math.floor(i / 3))),
    offset: offset.map(relative) as Vec3,
  };
}
