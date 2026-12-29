/**
 * Binds renderable gprims — `UsdGeom.Mesh` plus the parametric solids (`Cube` /
 * `Sphere` / `Cylinder` / `Capsule` / `Cone`) — to Three.js geometry and
 * attaches them under the robot's link objects.
 *
 * Primvars (`st` UV sets, `normals`, `displayColor`) resolve with USD
 * interpolation semantics — `:indices` de-referencing, vertex vs uniform /
 * faceVarying (de-indexed) layouts, multiple UV channels. Solids tessellate from their schema attributes. Geometry is left
 * in stage units; the global `metersPerUnit` scale is applied at the root in M9.
 */

import * as THREE from "three";
import { type Mat4, identity4, multiply } from "../kinematics/transforms.js";
import type { Vec2, Vec3 } from "../parser/ast.js";
import type { RobotDescription } from "../robot/RobotDescription.js";
import {
  type MaterialSubset,
  getMaterialSubsets,
  isInvisible,
  isNonVisualPurpose,
  isRenderableGprim,
  iterDrawnDescendants,
} from "../schemas/usdGeom.js";
import type { Prim } from "../usd/Prim.js";
import type { Stage } from "../usd/Stage.js";
import type { MdlModuleProvider } from "../usd/mdl/parseMdl.js";
import { computeLocalTransform, computeWorldTransform } from "../usd/xformOps.js";
import {
  type ColorMask,
  type PaintLayer,
  type ResolveMaterialOptions,
  type ResolvedMaterial,
  type ResolvedTexture,
  type SurfacePreference,
  resolveBoundMaterial,
} from "./MaterialBinding.js";
import { buildPointInstancerObject } from "./PointInstancerBinding.js";
import {
  type ChannelRemap,
  type TexelMath,
  TexelMathPhysicalMaterial,
  TexelMathStandardMaterial,
  needsTexelMath,
} from "./TexelMath.js";
import type { TextureProvider } from "./TextureBinding.js";
import type { ThreeUsdRobot } from "./ThreeUsdRobot.js";
import { triangulateFaces } from "./triangulate.js";
import { projectUvs } from "./uvProjection.js";

export type MeshKind = "visual" | "collision";

/**
 * Replaces material creation for mesh-like gprims (`Mesh` and the parametric
 * solids). Return `null` to fall back to the default `UsdShade` resolution —
 * the hook that lets the optional `three-usd-robot/nodes` entry build TSL
 * `NodeMaterial`s without the core depending on `three/webgpu` (M22).
 */
export type MaterialFactory = (prim: Prim, stage: Stage) => THREE.Material | null;

const DEFAULT_COLOR = 0x9a9a9a;

export type BindMeshesOptions = BuildGprimOptions & {
  loadVisuals?: boolean;
  loadCollisions?: boolean;
};

/** Interpolation domain of a resolved primvar (UsdGeom tokens; `varying` ⇒ `vertex`). */
type PrimvarInterpolation = "constant" | "uniform" | "vertex" | "faceVarying";

type ResolvedPrimvar = {
  /** Tuples after `primvars:<name>:indices` de-referencing. */
  values: number[][];
  interpolation: PrimvarInterpolation;
};

/** Element counts of the interpolation domains on a mesh. */
type MeshLens = { points: number; faceVertices: number; faces: number };

/**
 * Read a primvar (or a bare attribute like `normals`): applies the paired
 * `:indices` array, then resolves the interpolation — authored metadata
 * first, else inferred from the value count. Data too short for its domain
 * degrades to constant instead of producing a broken attribute.
 */
function readPrimvar(
  meshPrim: Prim,
  attrName: string,
  isTuple: (v: unknown) => boolean,
  lens: MeshLens,
): ResolvedPrimvar | null {
  const attr = meshPrim.GetAttribute(attrName);
  const raw = attr.Get();
  if (!isTuple(raw) || (raw as number[][]).length === 0) return null;
  const base = raw as number[][];
  let values = base;
  const idx = meshPrim.GetAttribute(`${attrName}:indices`).Get();
  if (isNumberArray(idx)) values = idx.map((i) => base[i] ?? base[0]!);

  const authored = attr.GetMetadata("interpolation");
  let interpolation: PrimvarInterpolation;
  if (authored === "varying")
    interpolation = "vertex"; // ≡ vertex on polygon meshes
  else if (
    authored === "constant" ||
    authored === "uniform" ||
    authored === "vertex" ||
    authored === "faceVarying"
  ) {
    interpolation = authored;
  } else if (values.length === lens.points && lens.points > 0) interpolation = "vertex";
  else if (values.length === lens.faceVertices && lens.faceVertices > 0)
    interpolation = "faceVarying";
  else if (values.length === lens.faces && lens.faces > 0) interpolation = "uniform";
  else interpolation = "constant";

  const needed =
    interpolation === "vertex"
      ? lens.points
      : interpolation === "faceVarying"
        ? lens.faceVertices
        : interpolation === "uniform"
          ? lens.faces
          : 1;
  if (values.length < needed) interpolation = "constant";
  return { values, interpolation };
}

/**
 * UV-set primvar names authored on a mesh — `"st"` first (three's `uv`
 * attribute / channel 0), extras sorted (`uv1`, `uv2`, …). The geometry and
 * material builders both derive the channel mapping from this order.
 */
/** UV-capable primvar value types (pxr spells it `texCoord2f`, assets vary). */
const UV_TYPE_NAMES: ReadonlySet<string> = new Set(["texcoord2f", "float2"]);

function meshUvSetNames(meshPrim: Prim): string[] {
  const sets: string[] = [];
  for (const attr of meshPrim.GetAttributes()) {
    const name = attr.GetName();
    if (!name.startsWith("primvars:") || name.endsWith(":indices")) continue;
    if (!attr.IsArray()) continue;
    if (!UV_TYPE_NAMES.has(attr.GetTypeName().toLowerCase())) continue;
    sets.push(name.slice("primvars:".length));
  }
  sets.sort((a, b) => (a === "st" ? -1 : b === "st" ? 1 : a < b ? -1 : 1));
  return sets;
}

function uvAttrName(index: number): string {
  return index === 0 ? "uv" : `uv${index}`;
}

function meshLens(meshPrim: Prim): MeshLens {
  const points = meshPrim.GetAttribute("points").Get();
  const counts = meshPrim.GetAttribute("faceVertexCounts").Get();
  const indices = meshPrim.GetAttribute("faceVertexIndices").Get();
  const hasTopology = isNumberArray(counts) && isNumberArray(indices);
  return {
    points: isVec3Array(points) ? points.length : 0,
    faceVertices: hasTopology ? (indices as number[]).length : 0,
    faces: hasTopology ? (counts as number[]).length : 0,
  };
}

/** The mesh's `primvars:displayColor`, resolved — shared by geometry & material. */
function displayColorPrimvar(meshPrim: Prim): ResolvedPrimvar | null {
  return readPrimvar(meshPrim, "primvars:displayColor", isVec3Array, meshLens(meshPrim));
}

/**
 * The mesh's authored normals, unless they are too few for their domain. A
 * single value holds for the whole mesh: a flat panel of a CAD part.
 */
function meshNormals(meshPrim: Prim, lens: MeshLens): ResolvedPrimvar | null {
  const normals =
    readPrimvar(meshPrim, "primvars:normals", isVec3Array, lens) ??
    readPrimvar(meshPrim, "normals", isVec3Array, lens);
  return normals?.interpolation === "constant" && normals.values.length > 1 ? null : normals;
}

/**
 * Build a `BufferGeometry` from a Mesh prim, or `null` if it has no points.
 *
 * Primvars resolve with full interpolation semantics (M19): `:indices` arrays
 * are de-referenced, vertex-interpolated `st` sets / `normals` /
 * `displayColor` bind onto the shared vertices, and any primvar with a value
 * per face or per face corner switches the mesh to a de-indexed layout where
 * every face corner owns its vertex. Extra UV sets become `uv1`, `uv2`, … in
 * {@link meshUvSetNames} order. Triangles wind counter-clockwise whatever the
 * mesh's `orientation`, and concave faces keep their outline (M42).
 *
 * When the mesh carries `materialBind` face subsets, the triangles are ordered
 * subset by subset and a geometry group is added for each — so the mesh can be
 * drawn with one material per subset (see {@link buildMeshMaterials}). Group
 * order matches {@link getMaterialSubsets}, with any unassigned faces last.
 */
export function buildMeshGeometry(meshPrim: Prim): THREE.BufferGeometry | null {
  const points = meshPrim.GetAttribute("points").Get();
  if (!isVec3Array(points) || points.length === 0) return null;

  const countsRaw = meshPrim.GetAttribute("faceVertexCounts").Get();
  const indicesRaw = meshPrim.GetAttribute("faceVertexIndices").Get();
  const counts = isNumberArray(countsRaw) ? countsRaw : null;
  const indices = isNumberArray(indicesRaw) ? indicesRaw : null;
  const lens: MeshLens = {
    points: points.length,
    faceVertices: counts && indices ? indices.length : 0,
    faces: counts && indices ? counts.length : 0,
  };

  const uvSets = meshUvSetNames(meshPrim).map((set) =>
    readPrimvar(meshPrim, `primvars:${set}`, isVec2Array, lens),
  );
  const normals = meshNormals(meshPrim, lens);
  const color = displayColorPrimvar(meshPrim);

  const geometry = new THREE.BufferGeometry();
  if (!counts || !indices) {
    if (indices) geometry.setIndex(indices.slice());
    addSharedVertices(geometry, points, uvSets, normals, color);
    return geometry;
  }

  const leftHanded = meshPrim.GetAttribute("orientation").Get() === "leftHanded";
  const { corners, faces, groups } = triangulateFaces(
    { points, counts, indices, leftHanded },
    getMaterialSubsets(meshPrim),
  );
  for (const g of groups) geometry.addGroup(g.start, g.count, g.materialIndex);

  // A value per face or face corner cannot live on shared vertices.
  const perFace = [...uvSets, normals, color].some(
    (p) => p?.interpolation === "faceVarying" || p?.interpolation === "uniform",
  );
  if (perFace) {
    addCornerVertices(geometry, points, indices, corners, faces, uvSets, normals, color);
  } else {
    const index = new (points.length > 65535 ? Uint32Array : Uint16Array)(corners.length);
    for (const [i, corner] of corners.entries()) index[i] = indices[corner]!;
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    addSharedVertices(geometry, points, uvSets, normals, color);
  }
  return geometry;
}

/** One vertex per point: every primvar is per point, constant or absent. */
function addSharedVertices(
  geometry: THREE.BufferGeometry,
  points: Vec3[],
  uvSets: (ResolvedPrimvar | null)[],
  normals: ResolvedPrimvar | null,
  color: ResolvedPrimvar | null,
): void {
  const set = (name: string, values: number[][], size: number) => {
    geometry.setAttribute(
      name,
      floatAttribute(points.length, size, (i) => values[i]),
    );
  };
  set("position", points, 3);
  if (normals?.interpolation === "vertex") {
    set("normal", normals.values, 3);
  } else if (normals?.interpolation === "constant") {
    set("normal", new Array(points.length).fill(normals.values[0]), 3);
  } else {
    geometry.computeVertexNormals();
  }
  for (const [i, uv] of uvSets.entries()) {
    if (uv?.interpolation === "vertex") set(uvAttrName(i), uv.values, 2);
  }
  if (color?.interpolation === "vertex") set("color", color.values, 3);
}

/**
 * De-indexed layout: one vertex per triangle corner, sampling each primvar in
 * its own interpolation domain.
 */
function addCornerVertices(
  geometry: THREE.BufferGeometry,
  points: Vec3[],
  indices: number[],
  corners: Uint32Array,
  faces: Uint32Array,
  uvSets: (ResolvedPrimvar | null)[],
  normals: ResolvedPrimvar | null,
  color: ResolvedPrimvar | null,
): void {
  const set = (name: string, size: number, valueAt: (i: number) => number[] | undefined) => {
    geometry.setAttribute(name, floatAttribute(corners.length, size, valueAt));
  };
  const setPrimvar = (name: string, size: number, { values, interpolation }: ResolvedPrimvar) => {
    set(name, size, (i) => {
      const corner = corners[i]!;
      switch (interpolation) {
        case "faceVarying":
          return values[corner] ?? values[0];
        case "vertex":
          return values[indices[corner]!] ?? values[0];
        case "uniform":
          return values[faces[Math.floor(i / 3)]!] ?? values[0];
        default:
          return values[0];
      }
    });
  };

  set("position", 3, (i) => points[indices[corners[i]!]!]);
  for (const [i, uv] of uvSets.entries()) {
    if (uv && uv.interpolation !== "constant") setPrimvar(uvAttrName(i), 2, uv);
  }
  if (normals) setPrimvar("normal", 3, normals);
  else geometry.computeVertexNormals();
  if (color && color.interpolation !== "constant") setPrimvar("color", 3, color);
}

/** A float attribute of `count` items; a missing value or component reads as 0. */
function floatAttribute(
  count: number,
  size: number,
  valueAt: (index: number) => readonly number[] | undefined,
): THREE.BufferAttribute {
  const array = new Float32Array(count * size);
  for (let i = 0; i < count; i++) {
    const value = valueAt(i);
    for (let k = 0; k < size; k++) array[i * size + k] = value?.[k] ?? 0;
  }
  return new THREE.BufferAttribute(array, size);
}

/**
 * Build geometry for any renderable gprim: `Mesh` via {@link buildMeshGeometry},
 * parametric solids from their schema attributes. Solids follow UsdGeom
 * semantics — sizes in stage units, centered at the origin, `axis` (default
 * `"Z"`) along the spine, and a capsule's `height` spans only its cylindrical
 * section. Returns `null` for unsupported prim types.
 */
export function buildGprimGeometry(prim: Prim): THREE.BufferGeometry | null {
  switch (prim.GetTypeName()) {
    case "Mesh":
      return buildMeshGeometry(prim);
    case "Cube": {
      const size = getNumber(prim, "size") ?? 2;
      return new THREE.BoxGeometry(size, size, size);
    }
    case "Sphere":
      return new THREE.SphereGeometry(getNumber(prim, "radius") ?? 1, 32, 16);
    case "Cylinder": {
      const radius = getNumber(prim, "radius") ?? 1;
      const height = getNumber(prim, "height") ?? 2;
      return orientSpine(new THREE.CylinderGeometry(radius, radius, height, 32), prim);
    }
    case "Capsule": {
      const radius = getNumber(prim, "radius") ?? 0.5;
      const height = getNumber(prim, "height") ?? 1;
      return orientSpine(new THREE.CapsuleGeometry(radius, height, 8, 32), prim);
    }
    case "Cone": {
      const radius = getNumber(prim, "radius") ?? 1;
      const height = getNumber(prim, "height") ?? 2;
      return orientSpine(new THREE.ConeGeometry(radius, height, 32), prim);
    }
    default:
      return null;
  }
}

export type BuildGprimOptions = {
  /** Resolves texture asset paths for mesh materials. */
  textureProvider?: TextureProvider;
  /**
   * Render `BasisCurves` that author `widths` as tube meshes instead of
   * 1-px lines (default `false`).
   */
  curveTubes?: boolean;
  /** Receives fidelity diagnostics (channel-packing mismatches, M19). */
  onWarn?: (message: string) => void;
  /** Parsed `.mdl` modules for MDL material family/value resolution (M20). */
  mdl?: MdlModuleProvider;
  /** Surface output to read when a material has several (default `"mdl"`, M39). */
  surfacePreference?: SurfacePreference;
  /**
   * Resolved materials shared between gprims of one stage (M39). The robot and
   * scene binders make their own when absent.
   */
  materialCache?: Map<string, ResolvedMaterial | undefined>;
  /** Overrides material creation for mesh-like gprims (M22). */
  materialFactory?: MaterialFactory;
  /**
   * Flag mesh-like gprims `castShadow` / `receiveShadow` (M25). Free until a
   * renderer enables shadow maps; fully transparent / transmissive meshes
   * still receive but do not cast (Three.js shadows would be opaque black).
   */
  shadows?: boolean;
};

/**
 * Build a renderable `THREE.Object3D` for any supported gprim (M18):
 * `Mesh` and the parametric solids become a `THREE.Mesh` (via
 * {@link buildGprimGeometry} + {@link buildMeshMaterials}), `Points` a
 * `THREE.Points`, and `BasisCurves` a `THREE.Group` holding one line — or,
 * with {@link BuildGprimOptions.curveTubes}, one tube mesh — per curve. A
 * `PointInstancer` becomes a `THREE.Group` of `THREE.InstancedMesh`es (M42).
 * Returns `null` for unsupported prim types and degenerate geometry.
 */
export function buildGprimObject(
  prim: Prim,
  stage?: Stage,
  options: BuildGprimOptions = {},
): THREE.Object3D | null {
  switch (prim.GetTypeName()) {
    case "Points":
      return buildPointsObject(prim, stage, resolveOptionsOf(options));
    case "BasisCurves":
      return buildBasisCurvesObject(
        prim,
        stage,
        options.curveTubes ?? false,
        resolveOptionsOf(options),
      );
    case "PointInstancer":
      if (!stage) return null;
      return buildPointInstancerObject(prim, stage, (gprim) =>
        buildGprimObject(gprim, stage, options),
      );
    default: {
      const geometry = buildGprimGeometry(prim);
      if (!geometry) return null;
      // The factory (M22) replaces the whole material; `null` means "not mine".
      const custom = stage && options.materialFactory ? options.materialFactory(prim, stage) : null;
      const mesh = custom
        ? new THREE.Mesh(geometry, custom)
        : buildDefaultMesh(prim, geometry, stage, options);
      if (options.shadows) applyShadowFlags(mesh);
      return mesh;
    }
  }
}

function buildDefaultMesh(
  prim: Prim,
  geometry: THREE.BufferGeometry,
  stage: Stage | undefined,
  options: BuildGprimOptions,
): THREE.Mesh {
  const resolution = resolveOptionsOf({ materialCache: new Map(), ...options });
  const { textureProvider, onWarn, mdl } = options;
  return new THREE.Mesh(
    stage ? withProjectedUvs(geometry, prim, stage, resolution) : geometry,
    buildMeshMaterials(prim, stage, textureProvider, onWarn, mdl, resolution),
  );
}

/** Lay out the parts whose material projects its textures (OmniPBR `project_uvw`, M42). */
function withProjectedUvs(
  geometry: THREE.BufferGeometry,
  prim: Prim,
  stage: Stage,
  resolution: ResolveMaterialOptions,
): THREE.BufferGeometry {
  const subsets = getMaterialSubsets(prim).map((subset) => subset.prim);
  const projections = [...subsets, prim].map(
    (binding) => resolveBoundMaterial(stage, binding, resolution)?.projection,
  );
  let projected = geometry;
  for (const space of new Set(projections)) {
    if (!space) continue;
    const toSpace = new THREE.Matrix4();
    if (space === "world") toSpace.fromArray(computeWorldTransform(prim));
    const ranges =
      subsets.length > 0
        ? geometry.groups.filter((group) => projections[group.materialIndex ?? 0] === space)
        : undefined;
    projected = projectUvs(projected, toSpace, ranges);
  }
  return projected;
}

function resolveOptionsOf(options: BuildGprimOptions): ResolveMaterialOptions {
  const { mdl, surfacePreference, materialCache, onWarn } = options;
  return {
    ...(mdl ? { mdl } : {}),
    ...(surfacePreference ? { surfacePreference } : {}),
    ...(materialCache ? { cache: materialCache } : {}),
    ...(onWarn ? { onWarn } : {}),
  };
}

/**
 * Mark a mesh for shadow rendering (M25): it always receives; it casts unless
 * every material slot is transparent or transmissive — Three.js shadow maps
 * render such a mesh as an opaque blocker, which reads worse than no shadow.
 */
function applyShadowFlags(mesh: THREE.Mesh): void {
  mesh.receiveShadow = true;
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  mesh.castShadow = materials.some((material) => {
    const transmission = (material as THREE.MeshPhysicalMaterial).transmission ?? 0;
    return !material.transparent && transmission === 0;
  });
}

/**
 * Flat color/opacity for point/curve materials — the same priority as meshes:
 * bound `UsdShade` diffuse → constant `primvars:displayColor` → default gray.
 */
function resolveFlatColor(
  prim: Prim,
  stage?: Stage,
  options: ResolveMaterialOptions = {},
): { color: THREE.Color; opacity: number; name?: string } {
  const color = new THREE.Color(DEFAULT_COLOR);
  const bound = stage ? resolveBoundMaterial(stage, prim, options) : undefined;
  if (bound?.color) {
    color.setRGB(bound.color[0], bound.color[1], bound.color[2]);
  } else {
    const displayColor = prim.GetAttribute("primvars:displayColor").Get();
    if (isVec3Array(displayColor) && displayColor[0]) {
      color.setRGB(displayColor[0][0], displayColor[0][1], displayColor[0][2]);
    }
  }
  const result: { color: THREE.Color; opacity: number; name?: string } = {
    color,
    opacity: bound?.opacity ?? 1,
  };
  if (bound?.name) result.name = bound.name;
  return result;
}

/** Mean of an authored `widths` array (USD widths are world-space diameters). */
function meanWidth(prim: Prim): number | undefined {
  const widths = prim.GetAttribute("widths").Get();
  if (!isNumberArray(widths) || widths.length === 0) return undefined;
  return widths.reduce((a, b) => a + b, 0) / widths.length;
}

/**
 * `Points` → `THREE.Points`. Per-point `primvars:displayColor` becomes vertex
 * colors; `widths` (diameters) have no per-point equivalent in
 * `PointsMaterial`, so their mean becomes the world-space point size. Without
 * widths, points draw as fixed 3-px dots.
 */
function buildPointsObject(
  prim: Prim,
  stage?: Stage,
  options?: ResolveMaterialOptions,
): THREE.Points | null {
  const points = prim.GetAttribute("points").Get();
  if (!isVec3Array(points) || points.length === 0) return null;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(flat3(points), 3));

  const flat = resolveFlatColor(prim, stage, options);
  const material = new THREE.PointsMaterial({ color: flat.color });
  if (flat.opacity < 1) {
    material.transparent = true;
    material.opacity = flat.opacity;
  }
  if (flat.name) material.name = flat.name;

  const displayColor = prim.GetAttribute("primvars:displayColor").Get();
  if (isVec3Array(displayColor) && displayColor.length === points.length && points.length > 1) {
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(flat3(displayColor), 3));
    material.vertexColors = true;
    material.color.set(0xffffff); // let the vertex colors drive
  }

  const width = meanWidth(prim);
  if (width !== undefined && width > 0) {
    material.size = width;
    material.sizeAttenuation = true;
  } else {
    material.size = 3;
    material.sizeAttenuation = false;
  }
  return new THREE.Points(geometry, material);
}

/** Polyline samples per cubic curve segment. */
const CURVE_DIVISIONS = 8;

/**
 * Uniform cubic basis matrices, rows weighting `[t³, t², t, 1]` —
 * `p(t) = [t³ t² t 1] · M · [P0 P1 P2 P3]ᵀ` (RenderMan/USD conventions).
 */
const CUBIC_BASES: Record<string, { m: number[][]; vstep: number }> = {
  // biome-ignore format: keep matrix layout readable
  bezier: {
    m: [
      [-1, 3, -3, 1],
      [3, -6, 3, 0],
      [-3, 3, 0, 0],
      [1, 0, 0, 0],
    ],
    vstep: 3,
  },
  // biome-ignore format: keep matrix layout readable
  bspline: {
    m: [
      [-1 / 6, 3 / 6, -3 / 6, 1 / 6],
      [3 / 6, -6 / 6, 3 / 6, 0],
      [-3 / 6, 0, 3 / 6, 0],
      [1 / 6, 4 / 6, 1 / 6, 0],
    ],
    vstep: 1,
  },
  // biome-ignore format: keep matrix layout readable
  catmullRom: {
    m: [
      [-1 / 2, 3 / 2, -3 / 2, 1 / 2],
      [2 / 2, -5 / 2, 4 / 2, -1 / 2],
      [-1 / 2, 0, 1 / 2, 0],
      [0, 2 / 2, 0, 0],
    ],
    vstep: 1,
  },
};

/**
 * Sample one cubic curve into a polyline. Periodic curves wrap their control
 * points and omit the closing sample (the caller closes with a `LineLoop`);
 * nonperiodic curves include both endpoints. Returns `null` when there are
 * too few CVs for a single segment.
 */
function sampleCubicCurve(cvs: Vec3[], basisName: string, periodic: boolean): Vec3[] | null {
  const basis = CUBIC_BASES[basisName] ?? CUBIC_BASES.bezier!;
  const n = cvs.length;
  const nseg = periodic ? Math.floor(n / basis.vstep) : Math.floor((n - 4) / basis.vstep) + 1;
  if (n < 4 || nseg < 1) return null;

  const out: Vec3[] = [];
  for (let s = 0; s < nseg; s++) {
    const i0 = s * basis.vstep;
    const P = [cvs[i0 % n]!, cvs[(i0 + 1) % n]!, cvs[(i0 + 2) % n]!, cvs[(i0 + 3) % n]!];
    // Segments share boundary points: sample [0, 1) per segment, plus the
    // final t=1 endpoint only on the last nonperiodic segment.
    const last = !periodic && s === nseg - 1 ? CURVE_DIVISIONS : CURVE_DIVISIONS - 1;
    for (let k = 0; k <= last; k++) {
      const t = k / CURVE_DIVISIONS;
      const w = [t * t * t, t * t, t, 1];
      const point: Vec3 = [0, 0, 0];
      for (let i = 0; i < 4; i++) {
        let b = 0;
        for (let j = 0; j < 4; j++) b += w[j]! * basis.m[j]![i]!;
        point[0] += b * P[i]![0];
        point[1] += b * P[i]![1];
        point[2] += b * P[i]![2];
      }
      out.push(point);
    }
  }
  return out;
}

/** A piecewise-linear `CurvePath` through `samples`, for tube tessellation. */
function polylinePath(samples: Vec3[], closed: boolean): THREE.CurvePath<THREE.Vector3> {
  const path = new THREE.CurvePath<THREE.Vector3>();
  const vecs = samples.map(([x, y, z]) => new THREE.Vector3(x, y, z));
  for (let i = 0; i < vecs.length - 1; i++) path.add(new THREE.LineCurve3(vecs[i]!, vecs[i + 1]!));
  if (closed) path.add(new THREE.LineCurve3(vecs[vecs.length - 1]!, vecs[0]!));
  return path;
}

/**
 * `BasisCurves` → a `THREE.Group` with one object per curve. `type="linear"`
 * connects the CVs directly; `type="cubic"` samples the authored `basis`
 * (`bezier` / `bspline` / `catmullRom`, uniform cubic evaluation) at
 * {@link CURVE_DIVISIONS} points per segment. `wrap="periodic"` closes each
 * curve (`THREE.LineLoop`). With `curveTubes` and authored `widths`, curves
 * tessellate into `TubeGeometry` meshes of radius `mean(widths) / 2` instead.
 */
function buildBasisCurvesObject(
  prim: Prim,
  stage: Stage | undefined,
  curveTubes: boolean,
  options?: ResolveMaterialOptions,
): THREE.Object3D | null {
  const points = prim.GetAttribute("points").Get();
  const counts = prim.GetAttribute("curveVertexCounts").Get();
  if (!isVec3Array(points) || !isNumberArray(counts) || counts.length === 0) return null;

  const curveType = prim.GetAttribute("type").Get() ?? "cubic";
  const basisName = prim.GetAttribute("basis").Get() ?? "bezier";
  const periodic = prim.GetAttribute("wrap").Get() === "periodic";

  const flat = resolveFlatColor(prim, stage, options);
  const width = meanWidth(prim);
  const asTubes = curveTubes && width !== undefined && width > 0;

  const material = asTubes
    ? new THREE.MeshStandardMaterial({ color: flat.color, roughness: 0.8, metalness: 0.1 })
    : new THREE.LineBasicMaterial({ color: flat.color });
  if (flat.opacity < 1) {
    material.transparent = true;
    material.opacity = flat.opacity;
  }
  if (flat.name) material.name = flat.name;

  const group = new THREE.Group();
  let offset = 0;
  for (const count of counts) {
    const cvs = points.slice(offset, offset + count);
    offset += count;
    const samples =
      curveType === "linear"
        ? cvs.length >= 2
          ? cvs
          : null
        : sampleCubicCurve(cvs, typeof basisName === "string" ? basisName : "bezier", periodic);
    if (!samples || samples.length < 2) continue;

    if (asTubes) {
      const path = polylinePath(samples, periodic);
      const geometry = new THREE.TubeGeometry(
        path,
        Math.max(samples.length, 2),
        width / 2,
        8,
        periodic,
      );
      group.add(new THREE.Mesh(geometry, material));
    } else {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(flat3(samples), 3));
      group.add(
        periodic ? new THREE.LineLoop(geometry, material) : new THREE.Line(geometry, material),
      );
    }
  }
  return group.children.length > 0 ? group : null;
}

function getNumber(prim: Prim, name: string): number | undefined {
  const v = prim.GetAttribute(name).Get();
  return typeof v === "number" ? v : undefined;
}

/** Rotate a Y-spined three.js primitive onto the prim's `axis` (USD default `Z`). */
function orientSpine(geometry: THREE.BufferGeometry, prim: Prim): THREE.BufferGeometry {
  const axis = prim.GetAttribute("axis").Get();
  if (axis === "Y") return geometry;
  if (axis === "X") return geometry.rotateZ(-Math.PI / 2);
  return geometry.rotateX(Math.PI / 2);
}

/** The UDIM tiles the given faces (default: all) lie on, told by the middle of each face. */
function readUdimTiles(meshPrim: Prim, uvSet: string | undefined, faces?: number[]): number[] {
  const counts = meshPrim.GetAttribute("faceVertexCounts").Get();
  const indices = meshPrim.GetAttribute("faceVertexIndices").Get();
  const uv = uvSet && readPrimvar(meshPrim, `primvars:${uvSet}`, isVec2Array, meshLens(meshPrim));
  if (!uv || !isNumberArray(counts) || !isNumberArray(indices)) return [1001];
  const wanted = faces && new Set(faces);
  const tiles = new Set<number>();
  let next = 0;
  for (const [face, count] of counts.entries()) {
    const start = next;
    next += count;
    if (wanted && !wanted.has(face)) continue;
    let [u, v] = [0, 0];
    for (let corner = start; corner < next; corner++) {
      const at = uv.interpolation === "faceVarying" ? corner : indices[corner]!;
      u += uv.values[at]?.[0] ?? 0;
      v += uv.values[at]?.[1] ?? 0;
    }
    const [column, row] = [Math.floor(u / count), Math.floor(v / count)];
    if (column >= 0 && column < 10 && row >= 0) tiles.add(1001 + column + 10 * row);
  }
  return tiles.size > 0 ? [...tiles] : [1001];
}

type MaterialResolution = Pick<ResolveMaterialOptions, "surfacePreference" | "cache">;

/**
 * Build a material for a gprim. Color priority: bound `UsdShade` material
 * (when `stage` is given) → `primvars:displayColor` → default gray. Textures
 * (via `textures`) become the matching `MeshStandardMaterial` maps — diffuse →
 * `map` (sRGB), plus `normalMap` / `roughnessMap` / `metalnessMap` / `aoMap`
 * (linear data) and emissive `emissiveMap`. Metalness / roughness / opacity /
 * emissive constants come from the bound material when present.
 */
export function buildMeshMaterial(
  meshPrim: Prim,
  stage?: Stage,
  textures?: TextureProvider,
  /** Resolve the material binding from here instead (a `GeomSubset`). */
  bindingPrim?: Prim,
  /** Receives fidelity diagnostics (M19). */
  onWarn?: (message: string) => void,
  /** Parsed `.mdl` modules for MDL material family/value resolution (M20). */
  mdl?: MdlModuleProvider,
  /** Which surface to read, and results shared between meshes (M39). */
  resolution: MaterialResolution = {},
): THREE.Material {
  const options: ResolveMaterialOptions = {
    ...resolution,
    ...(mdl ? { mdl } : {}),
    ...(onWarn ? { onWarn } : {}),
  };
  const bound: ResolvedMaterial =
    (stage && resolveBoundMaterial(stage, bindingPrim ?? meshPrim, options)) || {};

  // Resolve a channel's `THREE.Texture`, forwarding its wrap modes, UV-set
  // channel, colorspace and UV transform. An authored color space overrides
  // the per-channel default; `fallback` stands in for an unloadable image.
  const uvSetNames = meshUvSetNames(meshPrim);
  const isBindingSubset = ({ prim }: MaterialSubset) => prim.GetPath() === bindingPrim?.GetPath();
  const tilesOfChannel = new Map<number, number[]>();
  const udimTiles = (channel: number) => {
    let tiles = tilesOfChannel.get(channel);
    if (!tiles) {
      const faces = bindingPrim && getMaterialSubsets(meshPrim).find(isBindingSubset)?.faces;
      tiles = readUdimTiles(meshPrim, uvSetNames[channel], faces);
      tilesOfChannel.set(channel, tiles);
    }
    return tiles;
  };
  const tex = (
    rt: ResolvedTexture | undefined,
    cs: "srgb" | "linear",
    fallback: readonly [number, number, number],
  ) => {
    if (!rt || !textures) return null;
    // Projected coordinates take the place of the first UV set.
    const channel = bound.projection
      ? 0
      : (rt.uvChannel ?? (rt.uvSet ? Math.max(uvSetNames.indexOf(rt.uvSet), 0) : 0));
    const colorSpace =
      rt.sourceColorSpace === "raw" ? "linear" : rt.sourceColorSpace === "sRGB" ? "srgb" : cs;
    return textures(rt.path, {
      colorSpace,
      fallback,
      ...(rt.resolvedPath !== undefined ? { resolvedPath: rt.resolvedPath } : {}),
      ...(rt.wrapS ? { wrapS: rt.wrapS } : {}),
      ...(rt.wrapT ? { wrapT: rt.wrapT } : {}),
      ...(rt.transform ? { transform: rt.transform } : {}),
      ...(channel > 0 ? { channel } : {}),
      ...(/<UDIM>/i.test(rt.path) ? { udimTiles: udimTiles(channel) } : {}),
    });
  };

  const math: TexelMath = {};

  // Base color. A color map replaces the constant and the displayColor, which
  // then only stand in for an image that cannot be loaded.
  const plain = plainColor(bound, meshPrim);
  const tint: Vec3 = bound.tint ?? [1, 1, 1];
  const map = tex(
    bound.colorTexture,
    "srgb",
    plain.color.map((v, i) => (tint[i] ? v / tint[i] : 0)) as Vec3,
  );
  const color = new THREE.Color().setRGB(
    ...(map ? tint : plain.vertexColors ? WHITE : plain.color),
  );
  if (map && bound.colorTransform) {
    const { matrix, offset } = bound.colorTransform;
    math.colorTransform = {
      matrix: new THREE.Matrix3().fromArray(matrix).transpose(),
      offset: new THREE.Vector3(...offset),
    };
  }
  const mask = tex(bound.colorMask?.texture, "linear", [0, 0, 0]);
  if (mask && bound.colorMask) math.colorMask = { texture: mask, ...paintLayers(bound.colorMask) };

  // Roughness / metalness: three multiplies factor × the map's G / B channel;
  // other channels and value ranges go through the shader (M39). Unauthored
  // constants fall back to the UsdPreviewSurface / OmniPBR spec defaults
  // (roughness 0.5, metallic 0 — M29).
  const roughnessMap = tex(bound.roughnessTexture, "linear", [0.5, 0.5, 0.5]);
  const metalnessMap = tex(bound.metalnessTexture, "linear", [0, 0, 0]);
  let roughness = bound.roughness ?? 0.5;
  let metalness = bound.metalness ?? 0;
  if (roughnessMap) {
    const { factor, remap } = scalarMap(bound.roughnessTexture, bound.roughnessRange, "g");
    roughness = factor;
    if (remap) math.roughness = remap;
  }
  if (metalnessMap) {
    const { factor, remap } = scalarMap(bound.metalnessTexture, bound.metalnessRange, "b");
    metalness = factor;
    if (remap) math.metalness = remap;
  }

  const aoMap = tex(bound.occlusionTexture, "linear", [1, 1, 1]);
  const aoChannel = channelWeights(bound.occlusionTexture, "r");
  if (aoMap && aoChannel) math.occlusion = aoChannel;

  const normalMap = tex(bound.normalTexture, "linear", [0.5, 0.5, 1]);
  const detailNormalMap = normalMap && tex(bound.detailNormalTexture, "linear", [0.5, 0.5, 1]);
  if (detailNormalMap) {
    const scale = new THREE.Vector2(...(bound.detailNormalScale ?? [1, 1]));
    math.detailNormal = { texture: detailNormalMap, scale };
  }

  const emissiveMap = tex(bound.emissiveTexture, "srgb", [0, 0, 0]);
  const emissiveChannel = channelWeights(bound.emissiveTexture);
  if (emissiveMap && emissiveChannel) math.emission = emissiveChannel;
  const emissive = new THREE.Color().setRGB(
    ...(bound.emissiveColor ?? (emissiveMap ? WHITE : BLACK)),
  );

  // Opacity sourcing: a dedicated opacity texture → `alphaMap`; an opacity input
  // wired to the *same* image as the diffuse map → that map's own alpha channel
  // (no separate map needed). `opacityThreshold > 0` means alpha clip (a binary
  // cutout rendered in the opaque pass); otherwise sub-unit alpha blends.
  const opacity = bound.opacity ?? 1;
  const opacityTexture = bound.opacityTexture;
  const sharesColorMap =
    opacityTexture !== undefined &&
    sameImage(opacityTexture, bound.colorTexture) &&
    (opacityTexture.outputChannel === undefined || opacityTexture.outputChannel === "a");
  const alphaMap = sharesColorMap ? null : tex(opacityTexture, "linear", [1, 1, 1]);
  if (alphaMap && opacityTexture) {
    const weights =
      opacityTexture.outputChannel === "rgb"
        ? new THREE.Vector4(1 / 3, 1 / 3, 1 / 3, 0)
        : channelWeights(opacityTexture, "g");
    if (weights) math.opacity = weights;
  }
  const hasAlphaSource = opacity < 1 || sharesColorMap || !!alphaMap;
  const threshold = bound.opacityThreshold;
  const alphaTest = threshold !== undefined && threshold > 0 ? threshold : 0;
  // Alpha-clip masks render opaque (depth-written, discarded below the cutoff);
  // only true translucency uses the transparent/blended pass.
  const transparent = alphaTest === 0 && hasAlphaSource;

  const doubleSided = bound.doubleSided || meshPrim.GetAttribute("doubleSided").Get() === true;
  const params: THREE.MeshStandardMaterialParameters = {
    color,
    metalness,
    roughness,
    emissive,
    transparent,
    opacity,
    ...(!map && plain.vertexColors ? { vertexColors: true } : {}),
    ...(alphaTest > 0 ? { alphaTest } : {}),
    side: doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    ...(map ? { map } : {}),
    ...(alphaMap ? { alphaMap } : {}),
    ...(normalMap ? { normalMap } : {}),
    ...(roughnessMap ? { roughnessMap } : {}),
    ...(metalnessMap ? { metalnessMap } : {}),
    ...(aoMap ? { aoMap } : {}),
    ...(emissiveMap ? { emissiveMap } : {}),
  };

  // UsdPreviewSurface / Omni-MDL physical inputs promote the material (M19 /
  // M20); plain assets keep getting the cheaper MeshStandardMaterial.
  const physical =
    bound.ior !== undefined ||
    bound.clearcoat !== undefined ||
    bound.clearcoatRoughness !== undefined ||
    bound.specularColor !== undefined ||
    bound.specularIntensity !== undefined ||
    bound.transmission !== undefined ||
    bound.clearcoatNormalTexture !== undefined;
  const material = createMaterial(params, physical, math);
  if (material instanceof THREE.MeshPhysicalMaterial) {
    if (bound.ior !== undefined) material.ior = bound.ior;
    if (bound.clearcoat !== undefined) material.clearcoat = bound.clearcoat;
    if (bound.clearcoatRoughness !== undefined)
      material.clearcoatRoughness = bound.clearcoatRoughness;
    if (bound.specularColor) material.specularColor.setRGB(...bound.specularColor);
    // OmniPBR `specular_level` (M29).
    if (bound.specularIntensity !== undefined) material.specularIntensity = bound.specularIntensity;
    // OmniGlass (M20): a transmissive dielectric with a refraction volume.
    if (bound.transmission !== undefined) material.transmission = bound.transmission;
    if (bound.thickness !== undefined) material.thickness = bound.thickness;
    const clearcoatNormalMap = tex(bound.clearcoatNormalTexture, "linear", [0.5, 0.5, 1]);
    if (clearcoatNormalMap) {
      material.clearcoatNormalMap = clearcoatNormalMap;
      const s = bound.clearcoatNormalScale;
      if (s) material.clearcoatNormalScale.set(s[0], s[1]);
    }
  }
  if (bound.emissiveIntensity !== undefined) {
    material.emissiveIntensity = bound.emissiveIntensity;
    // Photometric emission (Omniverse nits, M29) follows the stage's light
    // calibration — the loader rescales it once `lightIntensityScale` is known.
    if (bound.emissivePhotometric) material.userData.emissivePhotometric = true;
  }
  if (normalMap) {
    if (bound.normalScale) {
      // OmniPBR (M29): `bump_factor` with the DirectX-by-default green flip.
      material.normalScale.set(bound.normalScale[0], bound.normalScale[1]);
    } else if (bound.normalTexture?.scale) {
      // UsdPreviewSurface normal maps author scale (2,2,2,1) / bias (−1,−1,−1,0)
      // to decode [0,1] → [−1,1]; three does that internally, so scale/2 is the
      // residual normalScale (the sign carries DirectX-style green flips).
      material.normalScale.set(bound.normalTexture.scale[0] / 2, bound.normalTexture.scale[1] / 2);
    }
  }
  // OmniPBR `ao_to_diffuse` (M29) weights the AO map (three: aoMapIntensity).
  if (aoMap && bound.occlusionStrength !== undefined)
    material.aoMapIntensity = bound.occlusionStrength;
  // Carry the USD material name so re-exports keep it (and dedupe by it).
  if (bound.name) material.name = bound.name;
  if (bound.simready) material.userData.simready = bound.simready;
  return material;
}

const WHITE: Vec3 = [1, 1, 1];
const BLACK: Vec3 = [0, 0, 0];

function createMaterial(
  params: THREE.MeshStandardMaterialParameters,
  physical: boolean,
  math: TexelMath,
): THREE.MeshStandardMaterial {
  if (!needsTexelMath(math)) {
    return physical
      ? new THREE.MeshPhysicalMaterial(params)
      : new THREE.MeshStandardMaterial(params);
  }
  const material = physical
    ? new TexelMathPhysicalMaterial(params)
    : new TexelMathStandardMaterial(params);
  material.texelMath = math;
  return material;
}

/** The mesh's color without textures: bound constant → `displayColor` → gray. */
function plainColor(
  bound: ResolvedMaterial,
  meshPrim: Prim,
): { color: Vec3; vertexColors: boolean } {
  if (bound.color) return { color: bound.color, vertexColors: false };
  const displayColor = displayColorPrimvar(meshPrim);
  const [r, g, b] = displayColor?.values[0] ?? new THREE.Color(DEFAULT_COLOR).toArray();
  return {
    color: [r ?? 0, g ?? 0, b ?? 0],
    // Per-vertex / per-face displayColor → vertex colors; the geometry
    // builder authors the matching `color` attribute.
    vertexColors: displayColor !== null && displayColor.interpolation !== "constant",
  };
}

/** True when two references show the same image (at the same coordinates). */
function sameImage(a: ResolvedTexture, b: ResolvedTexture | undefined): boolean {
  return b !== undefined && (a.resolvedPath ?? a.path) === (b.resolvedPath ?? b.path);
}

const CHANNELS = ["r", "g", "b", "a"] as const;

/** Weights picking a map's connected channel, or `undefined` for three's `native` one. */
function channelWeights(
  texture: ResolvedTexture | undefined,
  native?: "r" | "g" | "b",
): THREE.Vector4 | undefined {
  const channel = texture?.outputChannel;
  if (channel === undefined || channel === "rgb" || channel === native) return undefined;
  return weightsOf(channel);
}

function weightsOf(channel: (typeof CHANNELS)[number]): THREE.Vector4 {
  return new THREE.Vector4(...CHANNELS.map((c) => (c === channel ? 1 : 0)));
}

/** Express a map running over `range` as three's factor, with a shader remap where needed. */
function scalarMap(
  texture: ResolvedTexture | undefined,
  range: [number, number] | undefined,
  native: "g" | "b",
): { factor: number; remap?: ChannelRemap } {
  const [low, high] = range ?? [0, 1];
  const factor = Math.max(low, high, 0);
  const weights = channelWeights(texture, native);
  if ((low === 0 && !weights) || factor === 0) return { factor };
  const select = weights ?? weightsOf(native);
  return {
    factor,
    remap: { select: select.multiplyScalar((high - low) / factor), bias: low / factor },
  };
}

function paintLayers({ base, layers }: ColorMask): {
  layers: THREE.Vector4[];
  weights: THREE.Vector4;
} {
  const packed = ({ color, textured }: PaintLayer) => new THREE.Vector4(...color, textured ? 1 : 0);
  return {
    layers: [base, ...CHANNELS.map((channel) => layers[channel] ?? base)].map(packed),
    weights: new THREE.Vector4(...CHANNELS.map((channel) => (layers[channel] ? 1 : 0))),
  };
}

/**
 * Attach visual (and optionally collision) meshes to every link of a built
 * {@link ThreeUsdRobot}. Each mesh is positioned by its transform relative to
 * the owning link prim.
 */
export function bindRobotMeshes(
  stage: Stage,
  robot3d: ThreeUsdRobot,
  desc: RobotDescription,
  options: BindMeshesOptions = {},
): void {
  const loadVisuals = options.loadVisuals ?? true;
  const loadCollisions = options.loadCollisions ?? false;
  const gprimOptions: BuildGprimOptions = { materialCache: new Map(), ...options };

  for (const [key, link] of Object.entries(desc.links)) {
    const linkObj = robot3d.getLinkObject(key);
    const linkPrim = stage.GetPrimAtPath(link.primPath);
    if (!linkObj || !linkPrim) continue;

    // A mesh may be both visual and collision; attach it once, as visual.
    const visualSet = new Set(link.visualPrims);

    if (loadVisuals) {
      for (const meshPath of link.visualPrims) {
        attachGprim(stage, linkPrim, meshPath, linkObj, "visual", gprimOptions);
      }
    }
    if (loadCollisions) {
      for (const meshPath of link.collisionPrims ?? []) {
        if (loadVisuals && visualSet.has(meshPath)) continue;
        attachGprim(stage, linkPrim, meshPath, linkObj, "collision", gprimOptions);
      }
    }
  }
}

/**
 * Attach the gprims that belong to no link — the static scenery of a cell that
 * also contains robots. The authored prim hierarchy is mirrored with
 * `THREE.Group` nodes (each carrying `userData.primPath` and its prim's local
 * transform), so grouped scenery — a pallet and its cartons, a fence and its
 * wires — stays one movable subtree. World placements are unchanged, and the
 * loader's up-axis and unit normalization still applies at the robot root.
 * Collision-only (guide/proxy purpose) and invisible prims are skipped; a
 * gprim that merely carries `PhysicsCollisionAPI` still renders, like the
 * robot extractor's visual/collision split.
 */
export function bindSceneMeshes(
  stage: Stage,
  robot3d: ThreeUsdRobot,
  desc: RobotDescription,
  options: BuildGprimOptions = {},
): number {
  const owned = new Set<string>();
  for (const link of Object.values(desc.links)) {
    for (const path of link.visualPrims) owned.add(path);
    for (const path of link.collisionPrims ?? []) owned.add(path);
    owned.add(link.primPath);
  }

  // Ancestor prims materialize lazily, so subtrees with nothing renderable
  // produce no empty groups. Meshes register too: gprims can nest.
  const nodes = new Map<string, THREE.Object3D>();
  const containerFor = (prim: Prim): THREE.Object3D => {
    const parent = prim.GetParent();
    if (!parent || parent.IsPseudoRoot()) return robot3d;
    let node = nodes.get(parent.GetPath());
    if (!node) {
      node = new THREE.Group();
      node.name = parent.GetName();
      node.userData.kind = "scene";
      node.userData.primPath = parent.GetPath();
      placeAtLocal(node, parent);
      containerFor(parent).add(node);
      nodes.set(parent.GetPath(), node);
    }
    return node;
  };

  const gprimOptions: BuildGprimOptions = { materialCache: new Map(), ...options };

  let attached = 0;
  for (const prim of iterDrawnDescendants(stage.GetPseudoRoot())) {
    if (!isRenderableGprim(prim) || owned.has(prim.GetPath())) continue;
    // A gprim carrying PhysicsCollisionAPI with a visual purpose renders AND
    // collides — standard Omniverse authoring (Isaac rooms apply it straight
    // to their render meshes). Only guide/proxy purposes are collision-only,
    // matching the robot extractor; authored invisibility is honored too.
    if (isNonVisualPurpose(prim) || isInvisible(prim)) continue;
    // Skip gprims under a link (already bound relative to their link).
    if ([...owned].some((path) => prim.GetPath().startsWith(`${path}/`))) continue;

    const object = buildGprimObject(prim, stage, gprimOptions);
    if (!object) continue;
    tagObject(object, prim, "scene");
    placeAtLocal(object, prim);
    containerFor(prim).add(object);
    nodes.set(prim.GetPath(), object);
    attached++;
  }
  return attached;
}

/**
 * Name an object after its prim, and mark it — along with the parts of a curve
 * batch or an instancer — with what it is.
 */
function tagObject(object: THREE.Object3D, prim: Prim, kind: MeshKind | "scene"): void {
  object.name = prim.GetName();
  for (const part of [object, ...object.children]) {
    part.userData.kind = kind;
    part.userData.primPath = prim.GetPath();
  }
}

/** Fix `object` at its prim's local transform (scenery is static). */
function placeAtLocal(object: THREE.Object3D, prim: Prim): void {
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(computeLocalTransform(prim).matrix);
  object.matrixWorldNeedsUpdate = true;
}

/**
 * Materials for a mesh: one per `materialBind` face subset (matching the
 * geometry groups {@link buildMeshGeometry} adds) plus a trailing fallback for
 * faces no subset claims. A mesh without subsets gets a single material.
 */
export function buildMeshMaterials(
  meshPrim: Prim,
  stage?: Stage,
  textures?: TextureProvider,
  onWarn?: (message: string) => void,
  mdl?: MdlModuleProvider,
  resolution?: MaterialResolution,
): THREE.Material | THREE.Material[] {
  const build = (binding?: Prim) =>
    buildMeshMaterial(meshPrim, stage, textures, binding, onWarn, mdl, resolution);
  const subsets = stage ? getMaterialSubsets(meshPrim) : [];
  if (subsets.length === 0) return build();
  return [...subsets.map((s) => build(s.prim)), build()];
}

function attachGprim(
  stage: Stage,
  linkPrim: Prim,
  meshPath: string,
  parent: THREE.Object3D,
  kind: MeshKind,
  options: BuildGprimOptions,
): void {
  const meshPrim = stage.GetPrimAtPath(meshPath);
  if (!meshPrim) return;
  const object = buildGprimObject(meshPrim, stage, options);
  if (!object) return;

  tagObject(object, meshPrim, kind);
  // Collision gprims are loaded hidden; reveal via `robot.showCollision = true`.
  // They stay out of shadow passes even when revealed.
  if (kind === "collision") {
    object.visible = false;
    for (const part of [object, ...object.children]) {
      part.castShadow = false;
      part.receiveShadow = false;
    }
  }
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(relativeTransform(linkPrim, meshPrim));
  object.matrixWorldNeedsUpdate = true;
  parent.add(object);
}

/** Accumulated local transform from `linkPrim` (exclusive) down to `meshPrim` (inclusive). */
function relativeTransform(linkPrim: Prim, meshPrim: Prim): Mat4 {
  const chain: Prim[] = [];
  let p: Prim | null = meshPrim;
  const stop = linkPrim.GetPath();
  while (p && p.GetPath() !== stop) {
    chain.push(p);
    p = p.GetParent();
  }
  chain.reverse(); // top-most (just under link) → mesh

  let m = identity4();
  for (const prim of chain) {
    m = multiply(m, computeLocalTransform(prim).matrix);
  }
  return m;
}

// --- typed-array helpers -------------------------------------------------------

function flat3(v: Vec3[]): number[] {
  const out = new Array<number>(v.length * 3);
  for (let i = 0; i < v.length; i++) {
    out[i * 3] = v[i]![0];
    out[i * 3 + 1] = v[i]![1];
    out[i * 3 + 2] = v[i]![2];
  }
  return out;
}

function isNumberArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((n) => typeof n === "number");
}

function isVec3Array(v: unknown): v is Vec3[] {
  return Array.isArray(v) && v.every((e) => Array.isArray(e) && e.length === 3);
}

function isVec2Array(v: unknown): v is Vec2[] {
  return Array.isArray(v) && v.every((e) => Array.isArray(e) && e.length === 2);
}
