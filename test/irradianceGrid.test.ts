// Which points gather light, in what order, and what the scene looks like
// meanwhile (M42). three's own grid does the gathering; that needs a GPU.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { IrradianceGrid, type LightProbeGrid } from "../src/rendering.js";

type Bake = { start: number; count: number; pass: number };

/** Stands in for `LightProbeGridWebGL`: notes what is asked of it. */
class NotingGrid extends THREE.Light implements LightProbeGrid {
  readonly resolution: THREE.Vector3;
  readonly size: THREE.Vector3;
  readonly bakes: Bake[] = [];
  disposed = false;
  static onBake: (scene: THREE.Scene) => void = () => {};

  constructor(width: number, height: number, depth: number, nx: number, ny: number, nz: number) {
    super();
    this.size = new THREE.Vector3(width, height, depth);
    this.resolution = new THREE.Vector3(nx, ny, nz);
  }

  bake(_renderer: THREE.WebGLRenderer, scene: THREE.Scene, options: Partial<Bake>): void {
    const { start = 0, count = 0, pass = 0 } = options;
    this.bakes.push({ start, count, pass });
    NotingGrid.onBake(scene);
  }

  override dispose(): void {
    this.disposed = true;
  }
}

const renderer = {} as THREE.WebGLRenderer;

function gridsOf(scene: THREE.Scene): NotingGrid[] {
  return scene.children.filter((child): child is NotingGrid => child instanceof NotingGrid);
}

/** A block of 6 × 3 × 4 m standing on the floor at x = 10. */
function hall(...things: THREE.Object3D[]): THREE.Scene {
  const scene = new THREE.Scene();
  const block = new THREE.Mesh(new THREE.BoxGeometry(6, 3, 4), new THREE.MeshStandardMaterial());
  block.position.set(10, 1.5, 0);
  scene.add(block, ...things);
  return scene;
}

describe("IrradianceGrid", () => {
  it("spreads its points over what is visible", () => {
    const helper = new THREE.Mesh(new THREE.BoxGeometry(90, 90, 90));
    const hidden = helper.clone();
    hidden.visible = false;
    const scene = hall(helper, hidden);
    new IrradianceGrid(scene, NotingGrid, { exclude: [helper] }).update(renderer);
    const [grid] = gridsOf(scene) as [NotingGrid];
    expect(grid.size.toArray()).toEqual([6, 3, 4]);
    expect(grid.position.toArray()).toEqual([10, 1.5, 0]);
    expect(grid.resolution.toArray()).toEqual([6, 3, 4]);
  });

  it("widens the spacing where there would be too many points", () => {
    const scene = hall();
    const bounds = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(60, 10, 30));
    new IrradianceGrid(scene, NotingGrid, { bounds, spacing: 0.5 }).update(renderer);
    const { x, y, z } = (gridsOf(scene)[0] as NotingGrid).resolution;
    expect(x * y * z).toBeLessThanOrEqual(512);
    expect(x * y * z).toBeGreaterThan(350);
    expect(x / z).toBeCloseTo(2, 0);
  });

  it("works through all points and rounds, and shows only what is complete", () => {
    const scene = hall();
    const light = new IrradianceGrid(scene, NotingGrid, { bounces: 1 }); // 72 points, twice
    let calls = 1;
    while (!light.update(renderer, 50)) {
      expect(light.light).toBeNull();
      expect(gridsOf(scene)[0]?.visible).toBe(false);
      calls++;
    }
    expect(calls).toBe(3);
    const [grid] = gridsOf(scene) as [NotingGrid];
    expect(grid.bakes).toEqual([
      { start: 0, count: 50, pass: 0 },
      { start: 50, count: 22, pass: 0 },
      { start: 0, count: 28, pass: 1 },
      { start: 28, count: 44, pass: 1 },
    ]);
    expect(light.light).toBe(grid);
    expect(grid.visible).toBe(true);
  });

  it("keeps the former light until the next one is complete", () => {
    const scene = hall();
    const light = new IrradianceGrid(scene, NotingGrid);
    light.update(renderer);
    const [first] = gridsOf(scene) as [NotingGrid];
    light.update(renderer, 10);
    expect(light.light).toBe(first);
    expect(gridsOf(scene).map((grid) => grid.visible)).toEqual([true, false]);
    light.update(renderer);
    expect(first.disposed).toBe(true);
    expect(gridsOf(scene)).toEqual([light.light]);

    light.update(renderer, 10);
    const last = gridsOf(scene);
    light.dispose();
    expect(gridsOf(scene)).toEqual([]);
    expect(last.every((grid) => grid.disposed)).toBe(true);
    expect(light.light).toBeNull();
  });

  it("shows its points the sky and the dimmed lamps, and puts everything back", () => {
    const lamp = new THREE.MeshStandardMaterial({ emissive: 0xffffff, emissiveIntensity: 12 });
    const helper = new THREE.Object3D();
    const scene = hall(new THREE.Mesh(new THREE.BoxGeometry(), lamp), helper);
    const sky = new THREE.Texture();
    scene.environment = sky;
    scene.environmentIntensity = 0.7;
    const light = new IrradianceGrid(scene, NotingGrid, { exclude: [helper] });
    // What a reflection probe does: the sky stays the one from before.
    const picture = new THREE.Texture();
    scene.environment = picture;
    scene.environmentIntensity = 1;
    const color = new THREE.Color(0x123456);
    scene.background = color;

    let seen: unknown[] = [];
    NotingGrid.onBake = ({ background, backgroundIntensity }) => {
      seen = [background, backgroundIntensity, lamp.emissiveIntensity, helper.visible];
    };
    light.update(renderer);
    NotingGrid.onBake = () => {};
    expect(seen).toEqual([sky, 0.7, 3.2, false]);
    expect([scene.background, scene.backgroundIntensity]).toEqual([color, 1]);
    expect([scene.environment, scene.environmentIntensity]).toEqual([picture, 1]);
    expect([lamp.emissiveIntensity, helper.visible]).toEqual([12, true]);
  });

  it("takes the place of the environment's diffuse light, once", () => {
    new IrradianceGrid(hall(), NotingGrid);
    new IrradianceGrid(hall(), NotingGrid);
    const { lights_fragment_maps: chunk } = THREE.ShaderChunk as Record<string, string>;
    expect(
      chunk?.match(/if \( probeGrid < 0 \)\s+#endif\s+irradiance \+= getIBLIrradiance/g),
    ).toHaveLength(1);
    expect(chunk?.match(/iblRadiance \*= /g)).toHaveLength(1);
  });

  it("asks for a WebGLRenderer", () => {
    const webgpu = { isWebGPURenderer: true } as unknown as THREE.WebGLRenderer;
    expect(() => new IrradianceGrid(hall(), NotingGrid).update(webgpu)).toThrow("WebGLRenderer");
  });
});
