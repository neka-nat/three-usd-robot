/**
 * Standard / physical materials with the per-texel arithmetic that USD
 * materials ask for and three's `factor × map` cannot express (M39): a value
 * range over a roughness map, a map read from another channel, desaturated or
 * offset albedo, painted regions selected by a mask, a detail normal map.
 *
 * The arithmetic is patched into three's own shader chunks, so everything else
 * about the materials (lights, clear coat, fog, shadows, `clone()`) stays
 * three's. `WebGPURenderer` rebuilds materials as node materials and skips the
 * patch: there the plain factors apply, which callers choose as the closest
 * `factor × map`.
 */

import * as THREE from "three";

/** `value = factor × (bias + dot(texel, select))`, clamped to 0…1. */
export type ChannelRemap = { select: THREE.Vector4; bias: number };

export type TexelMath = {
  /** `rgb = matrix · texel + offset`, before the material color multiplies it. */
  colorTransform?: { matrix: THREE.Matrix3; offset: THREE.Vector3 };
  /**
   * Painted regions: `layers[0]`, then `layers[1…4]` mixed over it by the
   * mask's r, g, b, a where `weights` is 1. A layer is an RGB color, times the
   * color map where its `w` is 1.
   */
  colorMask?: { texture: THREE.Texture; layers: THREE.Vector4[]; weights: THREE.Vector4 };
  roughness?: ChannelRemap;
  metalness?: ChannelRemap;
  /** Weights of the opacity map's channels (three reads green). */
  opacity?: THREE.Vector4;
  /** The emissive map's channel that dims the emission (three reads a color). */
  emission?: THREE.Vector4;
  /** The occlusion map's channel (three reads red). */
  occlusion?: THREE.Vector4;
  /** A second tangent-space normal map blended over `normalMap`. */
  detailNormal?: { texture: THREE.Texture; scale: THREE.Vector2 };
};

/** Every texture that a material samples, the ones of its {@link TexelMath} included. */
export function texturesOf(material: THREE.Material): Set<THREE.Texture> {
  const { colorMask, detailNormal } = (material as { texelMath?: TexelMath }).texelMath ?? {};
  const held: unknown[] = [...Object.values(material), colorMask?.texture, detailNormal?.texture];
  const isTexture = (value: unknown): value is THREE.Texture =>
    (value as THREE.Texture | null | undefined)?.isTexture === true;
  return new Set(held.filter(isTexture));
}

/** True when `math` holds anything three's own chunks cannot do. */
export function needsTexelMath(math: TexelMath): boolean {
  return Object.keys(math).length > 0;
}

/** The part of three's compile-time shader object the patch touches. */
type PatchableShader = {
  uniforms: Record<string, { value: unknown }>;
  vertexShader: string;
  fragmentShader: string;
};

export class TexelMathStandardMaterial extends THREE.MeshStandardMaterial {
  texelMath: TexelMath = {};

  override copy(source: this): this {
    super.copy(source);
    this.texelMath = source.texelMath;
    return this;
  }

  override onBeforeCompile(shader: PatchableShader): void {
    patchShader(shader, this.texelMath);
  }

  override customProgramCacheKey(): string {
    return `${programKey(this.texelMath)}|${super.customProgramCacheKey()}`;
  }
}

export class TexelMathPhysicalMaterial extends THREE.MeshPhysicalMaterial {
  texelMath: TexelMath = {};

  override copy(source: this): this {
    super.copy(source);
    this.texelMath = source.texelMath;
    return this;
  }

  override onBeforeCompile(shader: PatchableShader): void {
    patchShader(shader, this.texelMath);
  }

  override customProgramCacheKey(): string {
    return `${programKey(this.texelMath)}|${super.customProgramCacheKey()}`;
  }
}

/** Every texture a material samples beyond three's own map slots. */
export function texelMathTextures(material: THREE.Material): THREE.Texture[] {
  const math = (material as { texelMath?: TexelMath }).texelMath;
  return [math?.colorMask?.texture, math?.detailNormal?.texture].filter(
    (texture): texture is THREE.Texture => texture !== undefined,
  );
}

/** Materials with equal keys share one program; values live in uniforms. */
function programKey(math: TexelMath): string {
  const uvOf = (texture: THREE.Texture | undefined) => texture?.channel ?? "";
  return [
    "usd-texel",
    ...Object.keys(math).sort(),
    uvOf(math.colorMask?.texture),
    uvOf(math.detailNormal?.texture),
  ].join(":");
}

function patchShader(shader: PatchableShader, math: TexelMath): void {
  const uniform = (name: string, value: unknown) => {
    shader.uniforms[name] = { value };
  };
  const vertex: string[] = [];
  const vertexMain: string[] = [];
  const fragment: string[] = [];

  /** Declare a sampler with its own UV varying; three only does so for its own maps. */
  const sampler = (name: string, texture: THREE.Texture) => {
    if (texture.matrixAutoUpdate) texture.updateMatrix();
    uniform(name, texture);
    uniform(`${name}Transform`, texture.matrix);
    const attribute = texture.channel > 0 ? `uv${texture.channel}` : "uv";
    if (texture.channel > 0) {
      vertex.push(
        `#ifndef USE_UV${texture.channel}`,
        `attribute vec2 ${attribute};`,
        `#define USE_UV${texture.channel}`,
        "#endif",
      );
    }
    vertex.push(`uniform mat3 ${name}Transform;`, `varying vec2 v_${name};`);
    vertexMain.push(`v_${name} = ( ${name}Transform * vec3( ${attribute}, 1.0 ) ).xy;`);
    fragment.push(`uniform sampler2D ${name};`, `varying vec2 v_${name};`);
  };

  let color = "sampledDiffuseColor.rgb";
  if (math.colorTransform) {
    uniform("usdColorMatrix", math.colorTransform.matrix);
    uniform("usdColorOffset", math.colorTransform.offset);
    fragment.push("uniform mat3 usdColorMatrix;", "uniform vec3 usdColorOffset;");
    color = `max( usdColorMatrix * ${color} + usdColorOffset, 0.0 )`;
  }
  if (math.colorMask) {
    sampler("usdColorMask", math.colorMask.texture);
    uniform("usdPaintLayers", math.colorMask.layers);
    uniform("usdPaintWeights", math.colorMask.weights);
    fragment.push(`uniform vec4 usdPaintLayers[ 5 ];
uniform vec4 usdPaintWeights;
vec3 usdPaintLayer( const in vec4 layer, const in vec3 texel ) {
	return layer.rgb * mix( vec3( 1.0 ), texel, layer.a );
}
vec3 usdPaint( const in vec3 texel ) {
	vec4 mask = texture2D( usdColorMask, v_usdColorMask ) * usdPaintWeights;
	vec3 color = usdPaintLayer( usdPaintLayers[ 0 ], texel );
	color = mix( color, usdPaintLayer( usdPaintLayers[ 1 ], texel ), mask.r );
	color = mix( color, usdPaintLayer( usdPaintLayers[ 2 ], texel ), mask.g );
	color = mix( color, usdPaintLayer( usdPaintLayers[ 3 ], texel ), mask.b );
	return mix( color, usdPaintLayer( usdPaintLayers[ 4 ], texel ), mask.a );
}`);
    color = `usdPaint( ${color} )`;
  }
  if (math.colorTransform || math.colorMask) {
    replaceInChunk(
      shader,
      "map_fragment",
      "diffuseColor *= sampledDiffuseColor;",
      `diffuseColor *= vec4( ${color}, sampledDiffuseColor.a );`,
      math.colorMask
        ? "#ifndef USE_MAP\n\tdiffuseColor.rgb *= usdPaint( vec3( 1.0 ) );\n#endif"
        : "",
    );
  }

  const remap = (
    name: string,
    { select, bias }: ChannelRemap,
    factor: string,
    texel: string,
    channel: string,
  ) => {
    uniform(`${name}Select`, select);
    uniform(`${name}Bias`, bias);
    fragment.push(`uniform vec4 ${name}Select;`, `uniform float ${name}Bias;`);
    replaceInChunk(
      shader,
      `${factor.replace("Factor", "map")}_fragment`,
      `${factor} *= ${texel}.${channel};`,
      `${factor} = saturate( ${factor} * ( ${name}Bias + dot( ${texel}, ${name}Select ) ) );`,
    );
  };
  if (math.roughness) {
    remap("usdRoughness", math.roughness, "roughnessFactor", "texelRoughness", "g");
  }
  if (math.metalness) {
    remap("usdMetalness", math.metalness, "metalnessFactor", "texelMetalness", "b");
  }

  const select = (
    name: string,
    channel: THREE.Vector4 | undefined,
    chunk: string,
    line: string,
    replacement: string,
  ) => {
    if (!channel) return;
    uniform(name, channel);
    fragment.push(`uniform vec4 ${name};`);
    replaceInChunk(shader, chunk, line, replacement);
  };
  select(
    "usdOpacitySelect",
    math.opacity,
    "alphamap_fragment",
    "texture2D( alphaMap, vAlphaMapUv ).g",
    "dot( texture2D( alphaMap, vAlphaMapUv ), usdOpacitySelect )",
  );
  select(
    "usdEmissionSelect",
    math.emission,
    "emissivemap_fragment",
    "totalEmissiveRadiance *= emissiveColor.rgb;",
    "totalEmissiveRadiance *= dot( emissiveColor, usdEmissionSelect );",
  );
  select(
    "usdOcclusionSelect",
    math.occlusion,
    "aomap_fragment",
    "texture2D( aoMap, vAoMapUv ).r",
    "dot( texture2D( aoMap, vAoMapUv ), usdOcclusionSelect )",
  );

  if (math.detailNormal) {
    sampler("usdDetailNormalMap", math.detailNormal.texture);
    uniform("usdDetailNormalScale", math.detailNormal.scale);
    fragment.push("uniform vec2 usdDetailNormalScale;");
    // Reoriented normal mapping, as OmniPBR's `add_detail_normal`.
    replaceInChunk(
      shader,
      "normal_fragment_maps",
      "mapN.xy *= normalScale;",
      `mapN.xy *= normalScale;
	vec3 usdDetail = texture2D( usdDetailNormalMap, v_usdDetailNormalMap ).xyz * 2.0 - 1.0;
	usdDetail = normalize( vec3( usdDetail.xy * usdDetailNormalScale, usdDetail.z ) );
	vec3 usdBase = normalize( mapN ) + vec3( 0.0, 0.0, 1.0 );
	usdDetail *= vec3( - 1.0, - 1.0, 1.0 );
	mapN = normalize( usdBase * dot( usdBase, usdDetail ) / usdBase.z - usdDetail );`,
    );
  }

  const declare = (source: string, lines: string[]) =>
    source.replace("#include <common>", `#include <common>\n${lines.join("\n")}`);
  shader.vertexShader = declare(shader.vertexShader, vertex).replace(
    "#include <uv_vertex>",
    `#include <uv_vertex>\n${vertexMain.join("\n")}`,
  );
  shader.fragmentShader = declare(shader.fragmentShader, fragment);
}

/** Inline one of three's chunks with a line replaced; `append` follows the chunk. */
function replaceInChunk(
  shader: PatchableShader,
  chunk: string,
  line: string,
  replacement: string,
  append = "",
): void {
  const source = (THREE.ShaderChunk as Record<string, string>)[chunk];
  if (!source?.includes(line)) return; // an unknown three: keep its own behavior
  shader.fragmentShader = shader.fragmentShader.replace(
    `#include <${chunk}>`,
    `${source.replace(line, replacement)}\n${append}`,
  );
}
