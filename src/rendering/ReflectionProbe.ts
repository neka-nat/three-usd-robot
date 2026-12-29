/**
 * A scene's own picture as its environment map (M40).
 *
 * An environment map lights everything as if nothing stood in between: inside
 * a cell or a room the sky shines through walls, floors stay bright under
 * machines, and metal mirrors a sky that is not there. Seen from a spot amid
 * the scene, the walls block the sky where they do in reality, and lamps,
 * floor and machines show up in the reflections.
 */

import * as THREE from "three";
import {
  type CaptureOptions,
  type Surroundings,
  captureScene,
  readSurroundings,
  solids,
  writeSurroundings,
} from "./sceneCapture.js";

export type ReflectionProbeOptions = CaptureOptions & {
  /**
   * Where the picture is taken, in world units: a free spot amid the things to
   * reflect — for a robot cell, the robot's own place, with the robot in
   * `exclude`. Default: eye height in the middle of the scene, or beside it
   * where that is closed in.
   */
  position?: THREE.Vector3;
  /** Which way the default position looks for floor and ceiling (default: along `scene.up`). */
  up?: "Y" | "Z";
  /** Edge length of the cube map in pixels (default 256). */
  size?: number;
  /** Nearest and farthest distance in the picture (default 0.05 and 1000). */
  near?: number;
  far?: number;
  /**
   * Pictures taken in a row, each lit by the one before (default 2): the first
   * holds direct light and the visible sky, every further one adds a bounce.
   * The light of the picture reaches every corner, occluded or not, so more
   * rounds brighten the scene beyond what a path tracer shows.
   */
  rounds?: number;
};

/** The default position in meters: height above the floor, and the room it needs around. */
const EYE_HEIGHT = 1.6;
const CLEARANCE = 1;

/**
 * Takes the picture and installs it as `scene.environment`:
 *
 * ```ts
 * await applyUsdEnvironment(robot, scene, { background: true });
 * const probe = new ReflectionProbe(scene, { exclude: [grid] });
 * probe.update(renderer); // again after the cell has changed
 * probe.dispose(); // gives the scene its former environment back
 * ```
 *
 * The environment set when the probe is created is the sky of the picture; set
 * up the scene, its lights and the environment first, and wait for
 * `robot.texturesReady` before taking it. A picture costs `6 × rounds` draws of
 * the scene, so take it when something changed, not every frame. One picture
 * serves the whole scene: right around `position`, approximate farther away.
 */
export class ReflectionProbe {
  readonly position: THREE.Vector3;
  readonly #sky: Surroundings;
  readonly #options: ReflectionProbeOptions;
  #target: THREE.WebGLRenderTarget | null = null;

  constructor(
    readonly scene: THREE.Scene,
    options: ReflectionProbeOptions = {},
  ) {
    this.#options = options;
    this.#sky = readSurroundings(scene);
    const up = options.up ?? (scene.up.z > scene.up.y ? "Z" : "Y");
    this.position =
      options.position?.clone() ?? freeSpot(scene, options.exclude ?? [], up === "Z" ? "z" : "y");
  }

  /** The current picture, prefiltered; `null` before the first {@link update}. */
  get texture(): THREE.Texture | null {
    return this.#target?.texture ?? null;
  }

  /** Take the picture (again) and light the scene with it. */
  update(renderer: THREE.WebGLRenderer): void {
    if ("isWebGPURenderer" in renderer) throw new Error("ReflectionProbe needs a WebGLRenderer");
    const { size = 256, near = 0.05, far = 1000, rounds = 2 } = this.#options;
    const { scene } = this;
    const { autoUpdate } = renderer.shadowMap;
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();

    const cube = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType });
    const camera = new THREE.CubeCamera(near, far, cube);
    camera.position.copy(this.position);
    const pmrem = new THREE.PMREMGenerator(renderer);
    const light = (): void => {
      const next = pmrem.fromCubemap(cube.texture);
      this.#target?.dispose();
      this.#target = next;
      writeSurroundings(scene, { environment: next.texture });
    };
    try {
      captureScene(scene, this.#sky, this.#options, () => {
        // Lit by nothing at first; the shadow maps are drawn once for all faces.
        renderer.setClearColor(0x000000, 1);
        cube.clear(renderer, true, true, false);
        renderer.setClearColor(clearColor, clearAlpha);
        light();
        renderer.shadowMap.autoUpdate = false;
        renderer.shadowMap.needsUpdate = true;
        for (let i = 0; i < Math.max(1, rounds); i++) {
          camera.update(renderer, scene);
          light();
        }
      });
    } finally {
      renderer.shadowMap.autoUpdate = autoUpdate;
      cube.dispose();
      pmrem.dispose();
    }
  }

  /** Free the picture and give the scene its former environment back. */
  dispose(): void {
    if (!this.#target) return;
    if (this.scene.environment === this.#target.texture) {
      const { environment, environmentIntensity, environmentRotation } = this.#sky;
      writeSurroundings(this.scene, {
        environment,
        environmentIntensity,
        environmentRotation,
      });
    }
    this.#target.dispose();
    this.#target = null;
  }
}

type Axis = "x" | "y" | "z";

/** Eye height above what lies in the middle of the scene, or the next best place around it. */
function freeSpot(scene: THREE.Scene, exclude: THREE.Object3D[], up: "y" | "z"): THREE.Vector3 {
  const across = up === "y" ? "z" : "y"; // the horizontal axis besides x
  scene.updateMatrixWorld();
  const { meshes, centers, bounds } = solids(scene, new Set(exclude));
  const center = new THREE.Vector3();
  if (bounds.isEmpty()) {
    center[up] = EYE_HEIGHT;
    return center;
  }
  // Not the middle of the bounds: a few strays far off or below the floor would move that.
  for (const axis of ["x", "y", "z"] as const) {
    const sorted = centers.map((c) => c[axis]).sort((a, b) => a - b);
    const strays = Math.floor(sorted.length / 10);
    center[axis] =
      ((sorted[strays] as number) + (sorted[sorted.length - 1 - strays] as number)) / 2;
  }
  center[up] += 0.01; // off the plane of a bare floor, which rays along it would hit at random
  const size = bounds.getSize(new THREE.Vector3());

  const caster = new THREE.Raycaster();
  /** Distance to the first surface; 0 when that shows its back, as from inside a machine. */
  const reach = (from: THREE.Vector3, axis: Axis, sign: number): number => {
    const direction = new THREE.Vector3();
    direction[axis] = sign;
    caster.set(from, direction);
    const hit = caster.intersectObjects(meshes, false)[0];
    if (!hit) return Number.POSITIVE_INFINITY;
    const normal = hit.face?.normal.clone().transformDirection(hit.object.matrixWorld);
    return normal && normal.dot(direction) > 0 ? 0 : hit.distance;
  };

  let best = center;
  let room = -1;
  for (const [i, j] of [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
  ] as const) {
    const spot = center.clone();
    spot.x += (i * size.x) / 4;
    spot[across] += (j * size[across]) / 4;
    const below = Math.min(reach(spot, up, -1), spot[up] - bounds.min[up]);
    const above = reach(spot, up, 1);
    spot[up] += Math.min(EYE_HEIGHT, (below + above) / 2) - below;
    const around = Math.min(
      reach(spot, "x", 1),
      reach(spot, "x", -1),
      reach(spot, across, 1),
      reach(spot, across, -1),
    );
    if (around > room) [best, room] = [spot, around];
    if (room >= CLEARANCE) break;
  }
  return best;
}
