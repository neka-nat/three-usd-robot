/**
 * What the probes of a scene share: the scene as it looks from inside, for the
 * moment its picture is taken (M40, M42).
 */

import * as THREE from "three";

export type CaptureOptions = {
  /**
   * Glowing surfaces enter the picture no brighter than this (default 3.2). A
   * lamp is often a bright mesh beside a light that already does its work, and
   * a small bright spot turns into blotches. RTX has the same limit behind the
   * first bounce: 3200 nits, which the loader's photometric scale makes 3.2.
   */
  maxEmission?: number;
  /** Left out of the picture: helpers, gizmos, or a robot that will move away. */
  exclude?: THREE.Object3D[];
};

/**
 * Run `capture` with the scene set up for a picture: without the excluded
 * objects, glowing surfaces dimmed, and `sky` around it. Puts all of that back;
 * the scene's environment is left to `capture`.
 */
export function captureScene(
  scene: THREE.Scene,
  sky: Surroundings,
  { exclude = [], maxEmission = 3.2 }: CaptureOptions,
  capture: () => void,
): void {
  const shown = readSurroundings(scene);
  const hidden = exclude.filter((object) => object.visible);
  const glowing = emissionsAbove(scene, maxEmission);
  try {
    for (const object of hidden) object.visible = false;
    for (const [material, { limited }] of glowing) material.emissiveIntensity = limited;
    // Where the scene has no environment, its background is all the sky there is.
    if (sky.environment) {
      writeSurroundings(scene, {
        background: sky.environment,
        backgroundIntensity: sky.environmentIntensity,
        backgroundRotation: sky.environmentRotation,
      });
      if ("backgroundBlurriness" in scene) scene.backgroundBlurriness = 0;
    }
    capture();
  } finally {
    for (const object of hidden) object.visible = true;
    for (const [material, { authored }] of glowing) material.emissiveIntensity = authored;
    const { environment: _, environmentIntensity: _i, environmentRotation: _r, ...rest } = shown;
    writeSurroundings(scene, rest);
    if (shown.backgroundBlurriness !== undefined) {
      scene.backgroundBlurriness = shown.backgroundBlurriness;
    }
  }
}

/** Materials that glow brighter than `limit`, with the intensity that would just reach it. */
function emissionsAbove(scene: THREE.Scene, limit: number) {
  const found = new Map<THREE.MeshStandardMaterial, { authored: number; limited: number }>();
  scene.traverseVisible((object) => {
    const { material } = object as THREE.Mesh;
    for (const entry of Array.isArray(material) ? material : [material]) {
      const { emissive, emissiveIntensity } = (entry ?? {}) as THREE.MeshStandardMaterial;
      if (!emissive || emissiveIntensity === undefined) continue;
      const peak = Math.max(emissive.r, emissive.g, emissive.b);
      if (peak * emissiveIntensity > limit) {
        found.set(entry as THREE.MeshStandardMaterial, {
          authored: emissiveIntensity,
          limited: limit / peak,
        });
      }
    }
  });
  return found;
}

export type Surroundings = {
  background: THREE.Scene["background"];
  backgroundIntensity: number;
  backgroundRotation: THREE.Euler;
  backgroundBlurriness?: number;
  environment: THREE.Texture | null;
  environmentIntensity: number;
  environmentRotation: THREE.Euler;
};

/** The scene's sky settings; three gained the numbers and rotations in r162–r163. */
export function readSurroundings(scene: THREE.Scene): Surroundings {
  return {
    background: scene.background,
    backgroundIntensity: scene.backgroundIntensity ?? 1,
    backgroundRotation: scene.backgroundRotation?.clone() ?? new THREE.Euler(),
    backgroundBlurriness: scene.backgroundBlurriness ?? 0,
    environment: scene.environment,
    environmentIntensity: scene.environmentIntensity ?? 1,
    environmentRotation: scene.environmentRotation?.clone() ?? new THREE.Euler(),
  };
}

/** Set a background or an environment; what comes with it falls back to neutral. */
export function writeSurroundings(scene: THREE.Scene, values: Partial<Surroundings>): void {
  for (const kind of ["background", "environment"] as const) {
    if (!(kind in values)) continue;
    scene[kind] = values[kind] as THREE.Texture | null;
    const [intensity, rotation] = [`${kind}Intensity`, `${kind}Rotation`] as const;
    if (intensity in scene) scene[intensity] = values[intensity] ?? 1;
    if (rotation in scene) scene[rotation].copy(values[rotation] ?? new THREE.Euler());
  }
}

/** The visible meshes as two-sided stand-ins for ray casting, their centers and their bounds. */
export function solids(scene: THREE.Scene, exclude: Set<THREE.Object3D>) {
  const meshes: THREE.Mesh[] = [];
  const centers: THREE.Vector3[] = [];
  const bounds = new THREE.Box3();
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  const visit = (object: THREE.Object3D): void => {
    // Merged meshes repeat what the prims show (see `MergedMeshes`).
    if (!object.visible || object.userData.merged || exclude.has(object)) return;
    const { isMesh, geometry } = object as THREE.Mesh;
    if (isMesh && geometry?.getAttribute("position")) {
      const mesh = new THREE.Mesh(geometry, material);
      mesh.matrixWorld.copy(object.matrixWorld);
      meshes.push(mesh);
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = new THREE.Box3().copy(geometry.boundingBox as THREE.Box3);
      if (!box.isEmpty()) {
        bounds.union(box.applyMatrix4(object.matrixWorld));
        centers.push(box.getCenter(new THREE.Vector3()));
      }
    }
    for (const child of object.children) visit(child);
  };
  visit(scene);
  return { meshes, centers, bounds };
}
