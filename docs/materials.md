# Materials

How `UsdShade` networks become Three.js materials, and how far each shading
system is covered.

## Coverage model

Materials target **UsdPreviewSurface fidelity plus Omniverse MDL and MaterialX
mappings**: constant and textured inputs, faceVarying / indexed UVs, multiple
UV sets, per-vertex display colors, physical extensions (`ior` / `clearcoat` /
specular workflow → `MeshPhysicalMaterial`), packed ORM maps,
`sourceColorSpace`, and purpose/strength-aware bindings.

Official Omniverse assets often author a look twice: as an MDL material and as a
`UsdPreviewSurface`, which can be a rough stand-in without the paint colors. The
loader reads the MDL one first, as Omniverse does (M39).
`surfacePreference: "preview"` reads the `UsdPreviewSurface` first, which is what
most other tools show. A material that cannot be read one way falls back to the
other.

## Textures

- **Paths** resolve from the layer or `.mdl` module that authored them (M39), so
  the images of referenced assets are found beside those assets.
- **Size** — images larger than 2048 pixels are scaled down while they decode.
  Official SimReady assets ship 4096² maps by the dozen, each 85 MB of GPU
  memory. `maxTextureSize` changes the limit; `0` keeps every image as authored.
- **Sharing** — all textures of one image share a single GPU upload, however
  many materials use it.
- **UDIM** — the tiles of a `<UDIM>` path that a mesh uses are packed into one
  atlas for it.
- **Arrival** — a robot can be used before its images are there. Wait for
  `robot.texturesReady` before a screenshot or a
  [reflection probe](./lighting.md#cells-and-rooms-light-from-the-scene-itself).
- **Filtering** — 16× anisotropic, which three clamps to the device maximum;
  `textureAnisotropy` changes it.

`loadTextures: false` skips them all. An application that builds geometry on its
own gets the same behavior from `createTextureProvider`.

## Omniverse MDL

MDL shaders are identified by `info:mdl:sourceAsset` and mapped **by family**
— no shader execution — and referenced `.mdl` modules are fetched and parsed
for their declaration values, so wrapper materials
(`export material X(*) = OmniPBR(…)`) render correctly even when the USD
shader authors no inputs at all. Value priority: authored USD inputs >
wrapper arguments > declaration defaults.

| MDL family | three.js mapping |
| --- | --- |
| `OmniPBR` (and derivatives, e.g. `OmniPBR_Opacity`) | color / metalness / roughness / emission, per-channel texture maps and packed `ORM_texture`, opacity, normal map with detail map, `texture_translate/rotate/scale`, projected textures, plus the OmniPBR semantics below |
| `OmniPBR_ClearCoat` | the OmniPBR mapping plus `clearcoat` / `clearcoatRoughness` / `clearcoatNormalMap`, once `enable_clearcoat` is on |
| `OmniGlass` | `MeshPhysicalMaterial` with `transmission` / `ior` (default 1.491) / `roughness` / `thickness`, glass color + texture |
| `OmniSurface(Lite)` | constants subset: diffuse color / metalness / roughness / IOR / coat / emission / opacity |
| Unreal exports (`OmniUe4Base`, `OmniUe4Translucent`) | color / roughness / metalness / specular / emission / opacity / normal map, and paint masks (M39) |

Modules exported from Unreal, such as those of Isaac's warehouses, name their
parameters as the artist did (`Albedo`, `MergeMapInput`, …). What a parameter
does only shows in the arithmetic of the module, so the loader evaluates that:
the `let` block that feeds the base material, not the material itself.

Other modules are read as OmniPBR when they have its parameters. Failing that,
the material's other surface is used, and without one the OmniPBR mapping as a
best effort, with a warning. Library modules named after a metal
(`Stainless_Steel_Brushed.mdl`) then count as metal.

### OmniPBR semantics

Omniverse evaluates OmniPBR with rules a plain parameter copy gets wrong, so
the mapping applies them (M29) — measured against stock Isaac assets
(Simple Room, Franka), where every item below is authored:

- **Declaration defaults** — an input nobody authored takes the OmniPBR
  default: base color 0.2 gray, roughness 0.5, metallic 0, specular 0.5.
  UsdPreviewSurface shaders use their spec fallbacks (roughness 0.5,
  metallic 0), and so do unbound meshes.
- **Albedo adjustments** — `albedo_desaturation` (toward luminance),
  `× albedo_brightness` and `+ albedo_add` apply to every texel of the albedo
  map; a constant color takes none of them. `diffuse_tint` multiplies both.
- **Map influence** — Omniverse mixes `lerp(constant, map, influence)` for
  roughness and metallic, with `reflection_roughness_texture_influence` /
  `metallic_texture_influence` defaulting to **0**: a map authored without
  its influence does nothing there, and the mapping honors that (with a
  warning). Packed `ORM_texture` channels follow the same rule.
- **`specular_level`** — the weight of a layer that reflects 8 %, so 0.5 is
  three's default 4 %; any other value promotes the material to
  `MeshPhysicalMaterial` with that weight as `specularIntensity`.
- **Normal maps** — OmniPBR expects **DirectX** maps by default
  (`flip_tangent_v = true`); three expects OpenGL ones, so `normalScale`
  lands as `(bump_factor, −bump_factor)` unless the flags say otherwise
  (`flip_tangent_u` flips red). Clear-coat normal maps follow
  `clearcoat_bump_factor` and the same flags. A detail map is blended on top.
- **`ao_to_diffuse`** — weights the AO map on diffuse lighting; its default 0
  drops the map (Omniverse ray-traces occlusion instead — pair the viewer
  with an [ambient-occlusion pass](./lighting.md#render-defaults-tone-mapping-shadows-exposure)).
  Otherwise it becomes `aoMapIntensity`.
- **Projected textures** — with `project_uvw`, common on floors, walls and
  fences, the textures are cast on the surface from six sides instead of
  following its UVs (M42). `world_or_object` lets them run on from one object to
  the next. The coordinates are computed for the pose the asset is loaded in.
- **Emission** — only with `enable_emission`. `emissive_intensity` is the light
  that leaves the surface, in lux; three expects a radiance, which is that
  divided by π (M40). OmniSurface states its unit in `emission_mode`. Like the
  stage's lights, the result is scaled with the resolved `lightIntensityScale`
  (kept in `material.userData.emissiveIntensityScale`) and counts toward the
  `"auto"` calibration. UsdPreviewSurface emission stays a unitless multiplier.
- **Opacity** — only with `enable_opacity`, which `OmniPBR_Opacity` has on.

## Surface finish

CAD models of machines bring a color and a roughness per part and not a single
texture. That looks right from a few meters away; close up, perfectly even faces
and razor-sharp edges give them away. `SurfaceFinish` (M43) adds what real
surfaces have: orange peel on paint, brushing on metal, grain on plastic, rubber
and concrete, and a small radius on sharp edges.

```ts
import { SurfaceFinish } from "three-usd-robot/helpers";

const finish = new SurfaceFinish(robot, { edgeRadius: 0.002 }); // meters
finish.dispose(); // as loaded again
```

Only plain materials get one: opaque, not glowing, without maps. The kind follows
what a SimReady asset states about the material
(`omni:simready:nonvisual:base` / `:coating`, kept in
`material.userData.simready`), else the name of the material, else its
metalness. `kindOf(material, mesh)` overrides that: return `"paint"`, `"metal"`,
`"plastic"`, `"rubber"`, `"concrete"`, or `null` for none. Meshes with more than
20,000 triangles keep their edges, as they were modeled with them.

It is meant for views from close by; from a distance the difference hardly shows.
The demo cell takes 0.3 s, a UR10e with 1.6 million triangles 0.8 s. The USD
export stays as it was. Create it before
[`MergedMeshes`](./runtime.md#fewer-draw-calls), which copies the geometry.
`roundEdges(geometry, { radius })` rounds the edges of a geometry of your own.

## MaterialX (parameter mapping)

MaterialX networks authored natively in UsdShade (`outputs:mtlx:surface` +
`ND_*` shaders) resolve the same way — by parameter mapping, without graph
execution. `ND_standard_surface_surfaceshader` maps `base × base_color` /
`metalness` / `specular_roughness` / `specular_IOR` / `coat(_roughness)` /
`transmission` / `emission (× emission_color)` / `opacity` / `normal` onto
the standard (or, when coat / transmission / IOR are authored, physical)
three material; the `ND_Usd*` compatibility nodes delegate to the
UsdPreviewSurface readers. Image and UV nodes are supported
(`ND_image_*` address modes, `ND_tiledimage_*` uvtiling/uvoffset,
`ND_texcoord_*` UV-channel index, `ND_geompropvalue_*` primvar name,
`ND_normalmap`), and constant-only `ND_multiply_* / ND_mix_* / ND_convert_*`
(plus `ND_constant_*` / `ND_dot_*`) fold into values. Anything that needs
real evaluation (noise, ramps, …) skips just that channel with a warning —
the rest of the material still renders — unless you opt into the TSL entry
below. External `.mtlx` file references (UsdMtlx) are not parsed; load them
with `loadMaterialXDocument` (a thin wrapper over three's official
`MaterialXLoader`) from `three-usd-robot/nodes`.

## Executing MaterialX graphs (optional, WebGPU)

The separate `three-usd-robot/nodes` entry converts `ND_*` graphs (noise,
ramps, math, images, procedural UV warps — a ~45-node practical subset) into
three.js TSL `MeshPhysicalNodeMaterial`s and plugs in through the loader's
`materialFactory` hook:

```ts
import { ThreeUsdRobotLoader } from "three-usd-robot";
import { createMaterialXNodeFactory } from "three-usd-robot/nodes";

const loader = new ThreeUsdRobotLoader({
  materialFactory: createMaterialXNodeFactory({ onWarn: console.warn }),
});
```

Requires `WebGPURenderer` (it falls back to WebGL2 internally). Graphs with
nodes outside the conversion table fall back to the parameter mapping with a
warning, and the WebGL core bundles never import `three/webgpu` / `three/tsl`
(verified at build time). See `examples/vite-webgpu-nodes` for a procedural
marble / worley / lava demo.

## Out of scope

Executing MDL (a language, not a graph — it would need an MDL SDK-class
compiler) beyond the arithmetic of Unreal exports; unknown `ND_*` surface shaders
fall back to the UsdPreviewSurface reads with a warning. Not yet supported:
collection-based material bindings, and the exotic curve schemas (`NurbsCurves`,
`HermiteCurves`, `NurbsPatch`), which load with a warning and are skipped.
