// Where a scene's own picture is taken from by default (M40). Taking it needs a
// GPU; the choice of the spot does not.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { ReflectionProbe } from "../src/rendering.js";

function box(
  size: [number, number, number],
  center: [number, number, number],
  material: THREE.Material = new THREE.MeshStandardMaterial(),
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
  mesh.position.set(...center);
  return mesh;
}

/** A hall of 12 × 4 × 8 m with its floor at y = 0, seen from inside. */
function hall(...things: THREE.Object3D[]): THREE.Scene {
  const scene = new THREE.Scene();
  const inside = new THREE.MeshStandardMaterial({ side: THREE.BackSide });
  const walls = new THREE.Mesh(new THREE.BoxGeometry(12, 4, 8), inside);
  // Walls that face inward, as a modeled room has them.
  walls.geometry.scale(-1, 1, 1);
  walls.material = new THREE.MeshStandardMaterial();
  walls.position.y = 2;
  scene.add(walls, ...things);
  return scene;
}

describe("ReflectionProbe default position (M40)", () => {
  it("is eye height in the middle of the scene", () => {
    const { position } = new ReflectionProbe(hall());
    expect(position.x).toBeCloseTo(0, 9);
    expect(position.y).toBeCloseTo(1.6, 6);
    expect(position.z).toBeCloseTo(0, 9);
  });

  it("measures the height from what stands there, unmoved by strays", () => {
    const table = box([2, 0.8, 1], [0, 0.4, 0]);
    const lamps = [-5, -4, -3, -2, 2, 3, 4, 5].map((x) => box([0.5, 0.1, 0.2], [x, 3.5, 0]));
    const stray = box([1, 1, 1], [90, -50, 3]);
    const { position } = new ReflectionProbe(hall(table, ...lamps, stray));
    expect(Math.abs(position.x)).toBeLessThan(1);
    expect(position.y).toBeCloseTo(2.4, 6);
  });

  it("stays below a low ceiling", () => {
    const duct = box([3, 0.5, 3], [0, 2.25, 0]);
    const { position } = new ReflectionProbe(hall(duct));
    // The middle height of the hall lies in the duct: look for a place beside it.
    expect(Math.abs(position.x) + Math.abs(position.z)).toBeGreaterThan(1.5);
    expect(position.y).toBeCloseTo(1.6, 6);
  });

  it("moves out of a machine that fills the middle", () => {
    const machine = box([3, 3.5, 2], [0, 1.75, 0]);
    const { position } = new ReflectionProbe(hall(machine));
    const inside = Math.abs(position.x) < 1.5 && Math.abs(position.z) < 1;
    expect(inside).toBe(false);
    expect(position.y).toBeCloseTo(1.6, 6);
  });

  it("does not mind what is hidden or left out", () => {
    const robot = new THREE.Group();
    robot.add(box([1, 3, 1], [0, 1.5, 0]));
    const guide = box([1, 3, 1], [0, 1.5, 0]);
    guide.visible = false;
    const { position } = new ReflectionProbe(hall(robot, guide), { exclude: [robot] });
    expect(position.toArray().map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, 1.6, 0]);
  });

  it("stands on a bare floor", () => {
    const scene = new THREE.Scene();
    const floor = new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2);
    scene.add(new THREE.Mesh(floor, new THREE.MeshStandardMaterial()));
    const { position } = new ReflectionProbe(scene);
    expect(position.toArray().map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, 1.6, 0]);
  });

  it("follows the scene's up axis", () => {
    const upright = () => {
      const scene = hall(box([3, 3.5, 2], [0, 1.75, 0]));
      const tilted = new THREE.Group().add(...scene.children);
      tilted.rotation.x = Math.PI / 2; // the hall of a Z-up world
      return new THREE.Scene().add(tilted);
    };
    const { position } = new ReflectionProbe(upright(), { up: "Z" });
    expect(position.z).toBeCloseTo(1.6, 6);
    expect(Math.abs(position.x) < 1.5 && Math.abs(position.y) < 1).toBe(false);

    const scene = upright();
    scene.up.set(0, 0, 1); // as with `THREE.Object3D.DEFAULT_UP`
    expect(new ReflectionProbe(scene).position.toArray()).toEqual(position.toArray());
  });

  it("copes with an empty scene, and takes a position as given", () => {
    expect(new ReflectionProbe(new THREE.Scene()).position.toArray()).toEqual([0, 1.6, 0]);
    const wanted = new THREE.Vector3(1, 2, 3);
    const probe = new ReflectionProbe(hall(), { position: wanted });
    expect(probe.position.toArray()).toEqual([1, 2, 3]);
    expect(probe.position).not.toBe(wanted);
    expect(probe.texture).toBeNull();
  });

  it("leaves the scene as it is until a picture is taken", () => {
    const scene = hall();
    const sky = new THREE.Texture();
    scene.environment = sky;
    const probe = new ReflectionProbe(scene);
    expect(scene.environment).toBe(sky);
    probe.dispose();
    expect(scene.environment).toBe(sky);
  });
});
