/**
 * Indirect light that differs from place to place (M42).
 *
 * An environment map lights the back of a shelf like the open floor. Here the
 * light that arrives by way of walls, floors and machines is gathered at points
 * all over the scene, so corners get darker, and a red wall tints what stands
 * beside it. The robot is lit by the points around it wherever it moves.
 */

import * as THREE from "three";
import {
  type CaptureOptions,
  type Surroundings,
  captureScene,
  readSurroundings,
  solids,
} from "./sceneCapture.js";

export type IrradianceGridOptions = CaptureOptions & {
  /** The volume to light, in world coordinates (default: around all visible meshes). */
  bounds?: THREE.Box3;
  /** Distance between the points in world units (default 1). */
  spacing?: number;
  /** Points at most (default 512); a volume that takes more gets a wider spacing. */
  maxProbes?: number;
  /** How often the gathered light is passed on (default 1). */
  bounces?: number;
  /** Nearest and farthest distance a point sees (default 0.02 and 1000). */
  near?: number;
  far?: number;
};

/** The part of three's `LightProbeGridWebGL` that is used here. */
export type LightProbeGrid = THREE.Light & {
  readonly resolution: THREE.Vector3;
  bake(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    options: {
      cubemapSize?: number;
      near?: number;
      far?: number;
      start?: number;
      count?: number;
      pass?: number;
    },
  ): void;
};

export type LightProbeGridConstructor = new (
  width: number,
  height: number,
  depth: number,
  widthProbes: number,
  heightProbes: number,
  depthProbes: number,
) => LightProbeGrid;

/** Pixels along the edge of what a point sees: enough for diffuse light. */
const CUBE_SIZE = 16;

/**
 * Gathers the light and adds it to the scene, with three r187's grid of light
 * probes (`WebGLRenderer` only), which is handed in as older releases lack it:
 *
 * ```ts
 * import { LightProbeGridWebGL } from "three/addons/lighting/LightProbeGridWebGL.js";
 *
 * await applyUsdEnvironment(robot, scene, { background: true });
 * const reflections = new ReflectionProbe(scene, { exclude: [grid] });
 * const light = new IrradianceGrid(scene, LightProbeGridWebGL, { exclude: [grid] });
 * reflections.update(renderer);
 * light.update(renderer); // all at once, or a few points per frame:
 * // if (busy) busy = !light.update(renderer, 8);
 * ```
 *
 * The environment set when the grid is created is the sky its points see. In
 * the volume of the grid it no longer adds diffuse light of its own, and its
 * reflections dim where less light arrives.
 */
export class IrradianceGrid {
  readonly #sky: Surroundings;
  readonly #options: IrradianceGridOptions;
  #light: LightProbeGrid | null = null;
  /** The grid being filled, and how many points of all its rounds are done. */
  #next: LightProbeGrid | null = null;
  #done = 0;

  constructor(
    readonly scene: THREE.Scene,
    readonly Grid: LightProbeGridConstructor,
    options: IrradianceGridOptions = {},
  ) {
    this.#options = options;
    this.#sky = readSurroundings(scene);
    replaceEnvironmentLight();
  }

  /** The light in use; `null` before the first round is complete. */
  get light(): THREE.Light | null {
    return this.#light;
  }

  /**
   * Gather the light at up to `probes` more points, by default at all of them.
   * Returns whether that completes the round: only then does the scene change.
   * The next call starts a new one, for a cell that has changed.
   */
  update(renderer: THREE.WebGLRenderer, probes = Number.POSITIVE_INFINITY): boolean {
    if ("isWebGPURenderer" in renderer) throw new Error("IrradianceGrid needs a WebGLRenderer");
    const { scene } = this;
    const { bounces = 1, near = 0.02, far = 1000 } = this.#options;
    if (!this.#next) {
      this.#next = this.#createGrid();
      this.#done = 0;
    }
    const next = this.#next;
    const total = next.resolution.x * next.resolution.y * next.resolution.z;
    const goal = Math.min(this.#done + probes, total * (1 + bounces));
    captureScene(scene, this.#sky, this.#options, () => {
      while (this.#done < goal) {
        const start = this.#done % total;
        const pass = Math.floor(this.#done / total);
        const count = Math.min(goal - this.#done, total - start);
        next.bake(renderer, scene, { cubemapSize: CUBE_SIZE, near, far, start, count, pass });
        this.#done += count;
      }
    });
    if (this.#done < total * (1 + bounces)) return false;
    drop(this.#light);
    this.#light = next;
    this.#next = null;
    next.visible = true;
    return true;
  }

  /** Remove the light and free it. */
  dispose(): void {
    drop(this.#light);
    drop(this.#next);
    this.#light = null;
    this.#next = null;
  }

  #createGrid(): LightProbeGrid {
    const { exclude = [], spacing = 1, maxProbes = 512 } = this.#options;
    this.scene.updateMatrixWorld();
    const bounds = this.#options.bounds ?? solids(this.scene, new Set(exclude)).bounds;
    const size = bounds.getSize(new THREE.Vector3());
    let step = spacing;
    let counts: [number, number, number];
    do {
      counts = [size.x, size.y, size.z].map((length) =>
        Math.max(1, Math.round(length / step)),
      ) as typeof counts;
      step *= 1.05;
    } while (counts[0] * counts[1] * counts[2] > Math.max(1, maxProbes));

    const grid = new this.Grid(size.x, size.y, size.z, ...counts);
    grid.name = "irradianceGrid";
    bounds.getCenter(grid.position);
    grid.visible = false; // until it is complete; `bake` shows it to itself
    this.scene.add(grid);
    return grid;
  }
}

function drop(grid: LightProbeGrid | null): void {
  grid?.removeFromParent();
  grid?.dispose();
}

/**
 * three adds a grid's light to that of the environment map, which knows no
 * walls. Inside a grid the environment steps back: no diffuse light, and rough
 * reflections as bright as the light around allows.
 */
function replaceEnvironmentLight(): void {
  const chunks = THREE.ShaderChunk as Record<string, string>;
  const { lights_fragment_begin: begin = "", lights_fragment_maps: maps = "" } = chunks;
  if (maps.includes("probeGrid")) return;
  const diffuse = /\w+ \+= getIBLIrradiance\( geometryNormal \);/;
  const specular = "radiance += iblRadiance;";
  if (!begin.includes("int probeGrid") || !diffuse.test(maps) || !maps.includes(specular)) {
    throw new Error(`IrradianceGrid needs three r187 or newer (this is r${THREE.REVISION})`);
  }
  chunks.lights_fragment_maps = maps
    .replace(
      diffuse,
      (line) => `
			#if NUM_LIGHT_PROBE_GRIDS > 0
				if ( probeGrid < 0 )
			#endif
			${line}`,
    )
    .replace(
      specular,
      `
	#if NUM_LIGHT_PROBE_GRIDS > 0
		if ( probeGrid >= 0 ) {
			float lightElsewhere = luminance( getIBLIrradiance( geometryNormal ) );
			float lightHere = min( luminance( irradiance ), lightElsewhere );
			iblRadiance *= mix( 1.0, lightHere / max( lightElsewhere, 1e-4 ), smoothstep( 0.0, 0.4, material.roughness ) );
		}
	#endif
	${specular}`,
    );
}
