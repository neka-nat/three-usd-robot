/**
 * Gives plain surfaces the structure that real ones have up close (M43).
 *
 * CAD models of machines come with a color and a roughness per part and not a
 * single texture. Lit well they look right from a few meters away; close up,
 * their perfectly even faces and razor-sharp edges give them away. This adds
 * orange peel to paint, brushing to metal, grain to plastic, rubber and
 * concrete, and a small radius to sharp edges. From a distance it hardly shows.
 */

import * as THREE from "three";
import type { SimReadyMaterial } from "../three/MaterialBinding.js";
import { type SurfaceKind, surfaceKindOfName } from "../three/surfaceKind.js";
import { projectUvs } from "../three/uvProjection.js";
import { refreshMerged } from "./MergedMeshes.js";
import { type FinishTextures, createFinishTextures } from "./finishTextures.js";
import { roundEdges } from "./roundEdges.js";

export type SurfaceFinishOptions = {
  /** Radius of sharp edges in meters (default 0.002); less on small and thin parts. 0 keeps them sharp. */
  edgeRadius?: number;
  /** How strong the bumps are (default 1); 0 leaves the materials alone. */
  strength?: number;
  /**
   * Decide the finish of a material yourself: a kind, `null` for none, or
   * `undefined` to go by {@link surfaceKindOf}.
   */
  kindOf?: (
    material: THREE.MeshStandardMaterial,
    mesh: THREE.Mesh,
  ) => SurfaceKind | null | undefined;
};

/** From here on a surface without any other hint is bare metal, below it is painted. */
const BARE_METAL = 0.75;

/** Meshes with more triangles were modeled with the radii of their edges. */
const FINELY_MODELED = 20000;

/**
 * The finish that suits a material: by what SimReady assets say it is made of
 * (`userData.simready`), else by its name, else by its metalness. `null` for
 * anything that has textures, glows or lets light through.
 */
export function surfaceKindOf(material: THREE.MeshStandardMaterial): SurfaceKind | null {
  if (!isPlain(material)) return null;
  const simready = material.userData.simready as SimReadyMaterial | undefined;
  if (simready?.base) {
    return surfaceKindOfName(`${simready.coating ?? ""} ${simready.base}`) ?? null;
  }
  const named = surfaceKindOfName(material.name);
  if (named !== undefined) return named;
  return material.metalness >= BARE_METAL ? "metal" : "paint";
}

/** A color, a roughness and a metalness, and nothing else. */
function isPlain(material: THREE.Material): material is THREE.MeshStandardMaterial {
  const standard = material as THREE.MeshPhysicalMaterial;
  return (
    standard.isMeshStandardMaterial &&
    !(standard.map || standard.normalMap || standard.roughnessMap || standard.metalnessMap) &&
    !(standard.transparent || standard.transmission > 0) &&
    standard.emissive.getHex() === 0
  );
}

/**
 * ```ts
 * const robot = await loader.loadAsync(url);
 * scene.add(robot);
 * const finish = new SurfaceFinish(robot);
 * const merged = new MergedMeshes(robot); // after it: this copies the geometry
 *
 * finish.dispose(); // as loaded again
 * ```
 *
 * Materials are changed in place and meshes get a new geometry; the ones of the
 * USD stage, and what is exported from it, stay as they are. Sizes are in
 * meters, for a root whose parent is not scaled.
 */
export class SurfaceFinish {
  /** The finish of each material that has one. */
  readonly kinds: ReadonlyMap<THREE.Material, SurfaceKind>;
  readonly #kinds = new Map<THREE.MeshStandardMaterial, SurfaceKind>();
  readonly #textures = new Map<SurfaceKind, FinishTextures>();
  readonly #restore: (() => void)[] = [];

  constructor(root: THREE.Object3D, options: SurfaceFinishOptions = {}) {
    this.kinds = this.#kinds;
    const { edgeRadius = 0.002, strength = 1, kindOf } = options;
    const kinds = new Map<THREE.Material, SurfaceKind | null>();
    const choose = (material: THREE.Material, mesh: THREE.Mesh): SurfaceKind | null => {
      if (!isPlain(material)) return null;
      const chosen = kindOf?.(material, mesh);
      return chosen === undefined ? surfaceKindOf(material) : chosen;
    };
    root.updateWorldMatrix(true, true);
    const toRoot = new THREE.Matrix4();
    if (root.parent) toRoot.copy(root.parent.matrixWorld).invert();

    const meshes: THREE.Mesh[] = [];
    root.traverse((object) => {
      if (isFinishable(object)) meshes.push(object);
    });
    for (const mesh of meshes) {
      const materials = [mesh.material].flat();
      for (const material of materials) {
        if (!kinds.has(material)) kinds.set(material, strength > 0 ? choose(material, mesh) : null);
      }
      const finished = materials.map((material) => kinds.get(material) != null);
      const triangles = (mesh.geometry.index ?? mesh.geometry.getAttribute("position")).count / 3;
      const round = edgeRadius > 0 && triangles <= FINELY_MODELED && materials.some(isPlain);
      if (!round && !finished.includes(true)) continue;

      const matrix = metersOf(mesh, toRoot);
      let geometry = mesh.geometry;
      if (round) {
        const scale = new THREE.Vector3().setFromMatrixScale(matrix);
        geometry = roundEdges(geometry, { radius: edgeRadius, scale });
      }
      if (finished.includes(true)) {
        const ranges = Array.isArray(mesh.material)
          ? geometry.groups.filter((group) => finished[group.materialIndex ?? 0])
          : undefined;
        geometry = projectUvs(geometry, matrix, ranges);
      }
      if (geometry !== mesh.geometry) this.#replaceGeometry(mesh, geometry);
    }
    for (const [material, kind] of kinds) {
      if (kind) this.#finish(material as THREE.MeshStandardMaterial, kind, strength);
    }
  }

  /** Take everything back: the meshes and materials are as they were before. */
  dispose(): void {
    for (const restore of this.#restore) restore();
    this.#restore.length = 0;
    for (const { normalMap, roughnessMap, map } of this.#textures.values()) {
      normalMap.dispose();
      roughnessMap.dispose();
      map?.dispose();
    }
    this.#textures.clear();
    this.#kinds.clear();
  }

  #replaceGeometry(mesh: THREE.Mesh, geometry: THREE.BufferGeometry): void {
    const original = mesh.geometry;
    mesh.geometry = geometry;
    refreshMerged(mesh);
    this.#restore.push(() => {
      if (mesh.geometry === geometry) {
        mesh.geometry = original;
        refreshMerged(mesh);
      }
      geometry.dispose();
    });
  }

  #finish(material: THREE.MeshStandardMaterial, kind: SurfaceKind, strength: number): void {
    let textures = this.#textures.get(kind);
    if (!textures) {
      textures = createFinishTextures(kind);
      this.#textures.set(kind, textures);
    }
    const { roughness } = material;
    const color = material.color.clone();
    const normalScale = material.normalScale.clone();
    material.normalMap = textures.normalMap;
    material.normalScale.setScalar(textures.slope * strength);
    material.roughnessMap = textures.roughnessMap;
    material.roughness = roughness * textures.roughness;
    if (textures.map) {
      material.map = textures.map;
      material.color.multiplyScalar(textures.color);
    }
    material.needsUpdate = true;
    this.#kinds.set(material, kind);
    this.#restore.push(() => {
      material.normalMap = null;
      material.normalScale.copy(normalScale);
      material.roughnessMap = null;
      material.roughness = roughness;
      material.map = null;
      material.color.copy(color);
      material.needsUpdate = true;
    });
  }
}

function isFinishable(object: THREE.Object3D): object is THREE.Mesh {
  const mesh = object as THREE.Mesh & { isSkinnedMesh?: boolean };
  if (!mesh.isMesh || mesh.isSkinnedMesh || mesh.userData.merged) return false;
  const { kind } = mesh.userData;
  if (kind === "collision" || kind === "ghost") return false;
  return Object.keys(mesh.geometry.morphAttributes).length === 0;
}

/**
 * From a mesh's own units to meters, along its own axes: the size it has in the
 * scene, and where it stands, so that neighbors do not show the same smudges.
 */
function metersOf(mesh: THREE.Mesh, toRoot: THREE.Matrix4): THREE.Matrix4 {
  const matrix = new THREE.Matrix4().multiplyMatrices(toRoot, mesh.matrixWorld);
  const instances = mesh as THREE.InstancedMesh;
  if (instances.isInstancedMesh && instances.count > 0) {
    const first = new THREE.Matrix4();
    instances.getMatrixAt(0, first);
    matrix.multiply(first);
  }
  const scale = new THREE.Vector3().setFromMatrixScale(matrix);
  const position = new THREE.Vector3().setFromMatrixPosition(matrix);
  return matrix.makeScale(scale.x, scale.y, scale.z).setPosition(position);
}
