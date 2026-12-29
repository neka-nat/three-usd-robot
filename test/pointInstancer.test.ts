import { readFileSync } from "node:fs";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { MergedMeshes, pickLink } from "../src/helpers.js";
import {
  Stage,
  ThreeUsdRobotLoader,
  buildGprimObject,
  extractRobotDescription,
  gatherGprimDescendants,
} from "../src/index.js";

const fixture = (name: string) => readFileSync(new URL(`../test-assets/${name}`, import.meta.url));
const loader = () => new ThreeUsdRobotLoader({ loadSceneGeometry: true, worldUp: "keep" });

/** World matrices of every copy of an instanced mesh. */
function copies(mesh: THREE.InstancedMesh): THREE.Matrix4[] {
  return Array.from({ length: mesh.count }, (_, i) => {
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(i, matrix);
    return matrix.premultiply(mesh.matrixWorld);
  });
}

function instancedMeshes(root: THREE.Object3D): THREE.InstancedMesh[] {
  const found: THREE.InstancedMesh[] = [];
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if ((o as THREE.InstancedMesh).isInstancedMesh) found.push(o as THREE.InstancedMesh);
  });
  return found;
}

/** Half precision quaternions are not quite unit length, and pxr takes them as they are. */
const HALF_PRECISION = 1e-3;

function expectSame(actual: THREE.Matrix4[], expected: THREE.Matrix4[]): void {
  const byX = (a: THREE.Matrix4, b: THREE.Matrix4) => a.elements[12] - b.elements[12];
  const flat = (matrices: THREE.Matrix4[]) => [...matrices].sort(byX).flatMap((m) => m.elements);
  expect(actual).toHaveLength(expected.length);
  const theirs = flat(expected);
  for (const [i, value] of flat(actual).entries()) {
    expect(Math.abs(value - theirs[i]!)).toBeLessThan(HALF_PRECISION);
  }
}

describe.each(["instancer.usda", "instancer.usdc"])("PointInstancer (%s)", (name) => {
  const load = () => loader().parse(new Uint8Array(fixture(name)));

  it("places the prototypes where pxr does", async () => {
    const robot = await load();
    // Written by pxr: shown instances only, with the transform of the prototype root.
    const expected = robot
      .stage!.GetPrimAtPath("/Cell/Parts")!
      .GetAttribute("expected:transforms")
      .Get() as unknown as { values: number[] }[];
    const lift = new THREE.Matrix4().makeTranslation(0, 0, 1); // the instancer's own
    const world = expected.map(({ values }) =>
      new THREE.Matrix4().fromArray(values).premultiply(lift),
    );
    const [bolt0, washer, bolt2, bolt5] = world as [
      THREE.Matrix4,
      THREE.Matrix4,
      THREE.Matrix4,
      THREE.Matrix4,
    ];

    const meshes = instancedMeshes(robot);
    const of = (type: string) => meshes.filter((m) => m.geometry.type === type).flatMap(copies);
    expectSame(of("SphereGeometry"), [washer]);
    expectSame(of("CylinderGeometry"), [bolt0, bolt2, bolt5]);
    const head = new THREE.Matrix4().makeTranslation(0, 0, 0.6);
    expectSame(
      of("BoxGeometry"),
      [bolt0, bolt2, bolt5].map((m) => m.clone().multiply(head)),
    );
  });

  it("draws the prototypes nowhere else, and nothing that was deactivated", async () => {
    const robot = await load();
    const plain: THREE.Object3D[] = [];
    robot.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && !(o as THREE.InstancedMesh).isInstancedMesh) plain.push(o);
    });
    expect(plain).toEqual([]);
    expect(robot.stage!.GetPrimAtPath("/Cell/Removed")).not.toBeNull();
    expect(robot.stage!.Traverse().map((p) => p.GetPath())).not.toContain("/Cell/Removed");
  });
});

describe("PointInstancer binding", () => {
  const HEADER = "#usda 1.0\n( metersPerUnit = 1 )";
  const stageOf = (body: string) => Stage.OpenFromString(`${HEADER}\n${body}`);
  const PARTS = `
def Xform "Cell" {
    def PointInstancer "Parts" {
        rel prototypes = [</Cell/Parts/Box>]
        int[] protoIndices = [0, 0, 0]
        point3f[] positions = [(0, 0, 0), (2, 0, 0), (4, 0, 0)]
        float3[] scales = [(1, 1, 1), (-1, 1, 1), (1, 1, 1)]
        def Cube "Box" { double size = 1 }
    }
}`;

  it("keeps the outside of mirrored copies outside", () => {
    const stage = stageOf(PARTS);
    const parts = buildGprimObject(stage.GetPrimAtPath("/Cell/Parts")!, stage)!;
    const meshes = instancedMeshes(parts);
    expect(meshes.map((m) => m.count)).toEqual([2, 1]);
    // Three.js decides what faces the viewer from the transform of the mesh.
    expect(meshes.map((m) => m.matrixWorld.determinant() > 0)).toEqual([true, false]);
    for (const mesh of meshes) {
      const hits = new THREE.Raycaster(
        new THREE.Vector3(copies(mesh)[0]!.elements[12], 0, 5),
        new THREE.Vector3(0, 0, -1),
      ).intersectObject(mesh);
      expect(hits[0]?.point.z).toBeCloseTo(0.5);
    }
  });

  it("belongs to the link or the scenery it is in", async () => {
    const stage = stageOf(PARTS);
    expect(gatherGprimDescendants(stage.GetPrimAtPath("/Cell")!)).toEqual(["/Cell/Parts"]);

    const link = PARTS.replace(
      'def Xform "Cell"',
      'def Xform "Cell" (prepend apiSchemas = ["PhysicsRigidBodyAPI"])',
    );
    expect(extractRobotDescription(stageOf(link)).links.Cell?.visualPrims).toEqual(["/Cell/Parts"]);
    const robot = await new ThreeUsdRobotLoader().parse(`${HEADER}\n${link}`);
    const ray = new THREE.Raycaster(new THREE.Vector3(4, 0, 5), new THREE.Vector3(0, 0, -1));
    robot.updateMatrixWorld(true);
    expect(pickLink(robot, ray)).toMatchObject({ primPath: "/Cell/Parts", kind: "visual" });
  });

  it("instances what a nested instancer draws", () => {
    const stage = stageOf(`
def PointInstancer "Rack" {
    rel prototypes = [</Rack/Shelf>]
    int[] protoIndices = [0, 0]
    point3f[] positions = [(0, 0, 0), (0, 0, 10)]
    def Xform "Shelf" {
        def PointInstancer "Boxes" {
            rel prototypes = [</Rack/Shelf/Boxes/Box>]
            int[] protoIndices = [0, 0, 0]
            point3f[] positions = [(1, 0, 0), (2, 0, 0), (3, 0, 0)]
            def Cube "Box" { token visibility = "inherited" }
            def Cube "Unused" {}
        }
        def Cube "Hidden" { token visibility = "invisible" }
        def Cube "Guide" { uniform token purpose = "guide" }
    }
}`);
    const [boxes, ...rest] = instancedMeshes(
      buildGprimObject(stage.GetPrimAtPath("/Rack")!, stage)!,
    );
    expect(rest).toEqual([]);
    const places = copies(boxes!).map((m) => [m.elements[12], m.elements[14]]);
    expect(places).toEqual([
      [1, 0],
      [2, 0],
      [3, 0],
      [1, 10],
      [2, 10],
      [3, 10],
    ]);
  });

  it("copies curves and points one by one", () => {
    const stage = stageOf(`
def PointInstancer "Dots" {
    rel prototypes = [</Dots/Cloud>]
    int[] protoIndices = [0, 0]
    point3f[] positions = [(0, 0, 0), (0, 5, 0)]
    def Points "Cloud" { point3f[] points = [(0, 0, 0), (1, 0, 0)] }
}`);
    const dots = buildGprimObject(stage.GetPrimAtPath("/Dots")!, stage)!;
    dots.updateMatrixWorld(true);
    expect(dots.children.map((c) => [c.type, c.matrixWorld.elements[13]])).toEqual([
      ["Points", 0],
      ["Points", 5],
    ]);
  });

  it("is left alone when look-alike meshes are merged", async () => {
    const robot = await loader().parse(`${HEADER}\n${PARTS}`);
    const merged = new MergedMeshes(robot);
    expect(merged.meshes).toEqual([]);
    expect(instancedMeshes(robot).map((m) => m.count)).toEqual([2, 1]);
  });
});
