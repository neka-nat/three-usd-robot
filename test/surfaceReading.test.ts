import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  Stage,
  type TextureOptions,
  buildMeshMaterial,
  parseMdl,
  resolveBoundMaterial,
} from "../src/index.js";
import {
  type TexelMath,
  TexelMathPhysicalMaterial,
  TexelMathStandardMaterial,
} from "../src/three/TexelMath.js";

// M39: which surface of a material is read, Unreal-exported MDL modules, and
// the per-texel arithmetic patched into three's shaders.

type Shaders = { mdl?: string; preview?: string; mesh?: string };

/** A triangle bound to a material with an MDL and / or a preview surface. */
function stageWith({ mdl, preview, mesh = "" }: Shaders): Stage {
  const shader = (name: string, body: string) => `
            def Shader "${name}"
            {
${body}
                token outputs:out
            }`;
  return Stage.OpenFromString(`#usda 1.0
def Xform "World"
{
    def Material "Mat"
    {
        ${mdl ? "token outputs:mdl:surface.connect = </World/Mat/Mdl.outputs:out>" : ""}
        ${preview ? "token outputs:surface.connect = </World/Mat/Preview.outputs:out>" : ""}
${mdl ? shader("Mdl", mdl) : ""}
${preview ? shader("Preview", `uniform token info:id = "UsdPreviewSurface"\n${preview}`) : ""}
    }
    def Mesh "geom"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        rel material:binding = </World/Mat>
        ${mesh}
    }
}`);
}

const geomOf = (stage: Stage) => stage.GetPrimAtPath("/World/geom")!;
const source = (module: string, name: string) => `
                uniform asset info:mdl:sourceAsset = @${module}@
                uniform token info:mdl:sourceAsset:subIdentifier = "${name}"`;
const omniPbr = (inputs: string) => `${source("OmniPBR.mdl", "OmniPBR")}\n${inputs}`;

describe("surface preference (M39)", () => {
  const both = stageWith({
    mdl: omniPbr("color3f inputs:diffuse_color_constant = (1, 0, 0)"),
    preview: "color3f inputs:diffuseColor = (0, 0, 1)",
  });

  it("reads the MDL surface first, and the preview surface on request", () => {
    expect(resolveBoundMaterial(both, geomOf(both))?.color).toEqual([1, 0, 0]);
    const preview = resolveBoundMaterial(both, geomOf(both), { surfacePreference: "preview" });
    expect(preview?.color).toEqual([0, 0, 1]);
  });

  it("reads the preview surface beside an MDL material it does not know", () => {
    const unknown = stageWith({
      mdl: source("Hammered_Copper.mdl", "Hammered_Copper"),
      preview: "color3f inputs:diffuseColor = (0, 0, 1)",
    });
    expect(resolveBoundMaterial(unknown, geomOf(unknown))?.color).toEqual([0, 0, 1]);
  });

  it("keeps the displayColor out of a texture, as the color of a missing image", () => {
    const stage = stageWith({
      preview: "color3f inputs:diffuseColor.connect = </World/Tex.outputs:rgb>",
      mesh: `color3f[] primvars:displayColor = [(1, 0, 0), (0, 1, 0), (0, 0, 1)] (
            interpolation = "vertex"
        )
    }
    def Shader "Tex"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @a.png@
        color3f outputs:rgb`,
    });
    let asked: TextureOptions | undefined;
    const material = buildMeshMaterial(geomOf(stage), stage, (_, options) => {
      asked = options;
      return new THREE.Texture();
    }) as THREE.MeshStandardMaterial;
    expect(material.color.toArray()).toEqual([1, 1, 1]);
    expect(material.vertexColors).toBe(false);
    expect(asked?.fallback).toEqual([1, 0, 0]);
  });
});

describe("Unreal-exported MDL (M39)", () => {
  /** The shape of the modules in NVIDIA's warehouse environments. */
  const module = (surface: string) =>
    parseMdl(`mdl 1.6;
import ::OmniUe4Base::OmniUe4Base;
export material MI_Wall(
    uniform texture_2d Albedo = texture_2d("a.png", ::tex::gamma_srgb),
    uniform texture_2d MergeMapInput = texture_2d("orm.png", ::tex::gamma_linear),
    uniform texture_2d Mask = texture_2d("mask.png", ::tex::gamma_linear),
    float4 PaintA = float4(1.0, 0.5, 0.0, 1.0),
    float RoughnessMin = 0.1,
    float RoughnessMax = 0.9,
    float UV_Tile = 2.0)
 = let {
    float3 CustomizedUV0_mdl = float3(float2(state::texture_coordinate(0).x,1.0-state::texture_coordinate(0).y), 0.0);
    float2 Local0 = float2(CustomizedUV0_mdl.x,CustomizedUV0_mdl.y) * UV_Tile;
    float4 Local1 = tex::lookup_float4(Albedo,float2(Local0.x,1.0-Local0.y),tex::wrap_repeat,tex::wrap_repeat);
    float4 Local2 = tex::lookup_float4(Mask,float2(Local0.x,1.0-Local0.y),tex::wrap_repeat,tex::wrap_repeat);
    float4 Local3 = tex::lookup_float4(MergeMapInput,float2(Local0.x,1.0-Local0.y),tex::wrap_repeat,tex::wrap_repeat);
${surface}
    } in ::OmniUe4Base(base_color: BaseColor_mdl, metallic: Metallic_mdl, roughness: Roughness_mdl, two_sided: true);`);

  const wall = stageWith({
    mdl: `${source("MI_Wall.mdl", "MI_Wall")}\nfloat inputs:RoughnessMax = 0.7`,
  });

  it("tells what a texture does from the output it feeds", () => {
    const mdl = module(`
    float3 BaseColor_mdl = math::lerp(float3(Local1.x,Local1.y,Local1.z), float3(PaintA.x,PaintA.y,PaintA.z), Local2.x);
    float Metallic_mdl = Local3.z;
    float Roughness_mdl = math::lerp(RoughnessMin, RoughnessMax, Local3.y);`);
    const bound = resolveBoundMaterial(wall, geomOf(wall), { mdl: () => mdl })!;
    expect(bound.colorTexture).toMatchObject({ path: "a.png", transform: { scale: [2, 2] } });
    expect(bound.colorMask).toMatchObject({
      texture: { path: "mask.png" },
      base: { color: [1, 1, 1], textured: true },
      layers: { r: { color: [1, 0.5, 0], textured: false } },
    });
    expect(bound.metalnessTexture).toMatchObject({ path: "orm.png", outputChannel: "b" });
    expect(bound.roughnessTexture).toMatchObject({ path: "orm.png", outputChannel: "g" });
    expect(bound.roughnessRange).toEqual([0.1, 0.7]); // the authored input beats the default
    expect(bound.doubleSided).toBe(true);
  });

  it("keeps a color that a white texel would turn black", () => {
    const mdl = module(`
    float3 BaseColor_mdl = math::lerp(float3(0.1, 0.4, 0.3), float3(1.0, 0.0, 0.5), Local2.x);
    float Metallic_mdl = 0.0;
    float Roughness_mdl = 0.5;`);
    const { tint, colorTransform } = resolveBoundMaterial(wall, geomOf(wall), {
      mdl: () => mdl,
    })!;
    const at = (row: number, red: number) =>
      tint![row]! * (colorTransform!.matrix[row * 3]! * red + colorTransform!.offset[row]!);
    expect([0, 1, 2].map((row) => at(row, 0))).toEqual([0.1, 0.4, 0.3].map(near));
    expect([0, 1, 2].map((row) => at(row, 1))).toEqual([1, 0, 0.5].map(near));
  });
});

const near = (value: number) => expect.closeTo(value, 5);

describe("shader patch (M39)", () => {
  const texture = new THREE.Texture();
  texture.channel = 1;
  const everything: TexelMath = {
    colorTransform: { matrix: new THREE.Matrix3(), offset: new THREE.Vector3() },
    colorMask: { texture, layers: [], weights: new THREE.Vector4() },
    roughness: { select: new THREE.Vector4(), bias: 0 },
    metalness: { select: new THREE.Vector4(), bias: 0 },
    opacity: new THREE.Vector4(),
    emission: new THREE.Vector4(),
    occlusion: new THREE.Vector4(),
    detailNormal: { texture, scale: new THREE.Vector2() },
  };

  it.each([
    ["standard", TexelMathStandardMaterial],
    ["physical", TexelMathPhysicalMaterial],
  ])("finds every line it replaces in three's %s shader", (_, Material) => {
    const material = new Material();
    material.texelMath = everything;
    const shader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.physical!.vertexShader,
      fragmentShader: THREE.ShaderLib.physical!.fragmentShader,
    };
    material.onBeforeCompile(shader);
    for (const line of [
      "diffuseColor *= vec4( usdPaint( max( usdColorMatrix",
      "roughnessFactor = saturate( roughnessFactor * ( usdRoughnessBias + dot( texelRoughness",
      "metalnessFactor = saturate( metalnessFactor * ( usdMetalnessBias + dot( texelMetalness",
      "dot( texture2D( alphaMap, vAlphaMapUv ), usdOpacitySelect )",
      "dot( emissiveColor, usdEmissionSelect )",
      "dot( texture2D( aoMap, vAoMapUv ), usdOcclusionSelect )",
      "mapN = normalize( usdBase",
    ]) {
      expect(shader.fragmentShader).toContain(line);
    }
    expect(shader.vertexShader).toContain("v_usdColorMask = ( usdColorMaskTransform * vec3( uv1");
    expect(shader.uniforms.usdColorMask?.value).toBe(texture);
  });

  it("survives clone(), and shares programs between equal kinds of arithmetic", () => {
    const material = new TexelMathStandardMaterial();
    material.texelMath = { roughness: { select: new THREE.Vector4(1, 0, 0, 0), bias: 0.2 } };
    const copy = material.clone();
    expect(copy.texelMath).toEqual(material.texelMath);
    expect(copy.customProgramCacheKey()).toBe(material.customProgramCacheKey());
    expect(new TexelMathStandardMaterial().customProgramCacheKey()).not.toBe(
      material.customProgramCacheKey(),
    );
  });
});
