import * as THREE from "three";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MergedMeshes,
  highlightLink,
  pickLink,
  restoreLinkMaterials,
  setLinkMaterial,
} from "../src/helpers.js";
import {
  type ThreeUsdRobot,
  ThreeUsdRobotLoader,
  exportThreeUsdRobot,
  serializeUsda,
} from "../src/index.js";

/** Two links with two meshes each, and scenery: a mirrored crate, a lamp with subsets, a pane. */
const CELL = `#usda 1.0
(
    defaultPrim = "Cell"
    metersPerUnit = 1
    upAxis = "Y"
)

def Xform "Cell"
{
    def Xform "Arm" (
        prepend apiSchemas = ["PhysicsArticulationRootAPI"]
    )
    {
        def Xform "base" (
            prepend apiSchemas = ["PhysicsRigidBodyAPI"]
        )
        {
            def Cube "foot"
            {
                double size = 0.4
                rel material:binding = </Cell/Looks/Steel>
            }
            def Cube "column"
            {
                double size = 0.2
                double3 xformOp:translate = (0, 0.3, 0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Cell/Looks/SteelAgain>
            }
        }
        def Xform "boom" (
            prepend apiSchemas = ["PhysicsRigidBodyAPI"]
        )
        {
            double3 xformOp:translate = (0, 0.5, 0)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            def Cube "beam"
            {
                double size = 0.1
                rel material:binding = </Cell/Looks/Steel>
            }
            def Sphere "tip"
            {
                double radius = 0.1
                double3 xformOp:translate = (0.6, 0, 0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Cell/Looks/SteelAgain>
            }
        }
        def PhysicsRevoluteJoint "swing"
        {
            uniform token physics:axis = "Z"
            rel physics:body0 = </Cell/Arm/base>
            rel physics:body1 = </Cell/Arm/boom>
            point3f physics:localPos0 = (0, 0.5, 0)
            float physics:lowerLimit = -90
            float physics:upperLimit = 90
        }
    }

    def Xform "Pallet"
    {
        double3 xformOp:translate = (2, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Mesh "plate"
        {
            uniform bool doubleSided = 0
            int[] faceVertexCounts = [4]
            int[] faceVertexIndices = [0, 1, 2, 3]
            point3f[] points = [(0, 0, 0), (0, 0, 1), (1, 0, 1), (1, 0, 0)]
            rel material:binding = </Cell/Looks/Steel>
        }
        def Mesh "mirrored"
        {
            uniform bool doubleSided = 0
            int[] faceVertexCounts = [4]
            int[] faceVertexIndices = [0, 1, 2, 3]
            point3f[] points = [(0, 0, 0), (0, 0, 1), (1, 0, 1), (1, 0, 0)]
            float3 xformOp:scale = (-1, 2, 1)
            uniform token[] xformOpOrder = ["xformOp:scale"]
            rel material:binding = </Cell/Looks/Steel>
        }
        def Cube "crate"
        {
            double size = 0.5
            rel material:binding = </Cell/Looks/Wood>
        }
    }

    def Mesh "lamp"
    {
        int[] faceVertexCounts = [3, 3, 3]
        int[] faceVertexIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8]
        point3f[] points = [(4, 0, 0), (5, 0, 0), (4, 1, 0), (4, 2, 0), (5, 2, 0), (4, 3, 0), (4, 4, 0), (5, 4, 0), (4, 5, 0)]
        def GeomSubset "housing" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            uniform token elementType = "face"
            uniform token familyName = "materialBind"
            int[] indices = [0, 2]
            rel material:binding = </Cell/Looks/Steel>
        }
        def GeomSubset "tube" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            uniform token elementType = "face"
            uniform token familyName = "materialBind"
            int[] indices = [1]
            rel material:binding = </Cell/Looks/Glow>
        }
    }

    def Cube "pane"
    {
        double size = 1
        double3 xformOp:translate = (-3, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        rel material:binding = </Cell/Looks/Glass>
    }

    def Scope "Looks"
    {
        def Material "Steel"
        {
            token outputs:surface.connect = </Cell/Looks/Steel/S.outputs:surface>
            def Shader "S"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.5, 0.5, 0.6)
                float inputs:metallic = 1
                token outputs:surface
            }
        }
        def Material "SteelAgain"
        {
            token outputs:surface.connect = </Cell/Looks/SteelAgain/S.outputs:surface>
            def Shader "S"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.5, 0.5, 0.6)
                float inputs:metallic = 1
                token outputs:surface
            }
        }
        def Material "Wood"
        {
            token outputs:surface.connect = </Cell/Looks/Wood/S.outputs:surface>
            def Shader "S"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.6, 0.4, 0.2)
                token outputs:surface
            }
        }
        def Material "Glow"
        {
            token outputs:surface.connect = </Cell/Looks/Glow/S.outputs:surface>
            def Shader "S"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:emissiveColor = (1, 1, 1)
                token outputs:surface
            }
        }
        def Material "Glass"
        {
            token outputs:surface.connect = </Cell/Looks/Glass/S.outputs:surface>
            def Shader "S"
            {
                uniform token info:id = "UsdPreviewSurface"
                float inputs:opacity = 0.3
                token outputs:surface
            }
        }
    }
}
`;

const EVERYWHERE = new THREE.OrthographicCamera(-100, 100, 100, -100, -100, 100);

type Drawn = { calls: number; triangles: string[] };

/**
 * What a renderer would draw of `root`: every triangle that is not culled, in
 * world space, with the way it faces, its normals and its color.
 */
function draw(root: THREE.Object3D): Drawn {
  root.updateMatrixWorld();
  const frustum = new THREE.Frustum().setFromProjectionMatrix(EVERYWHERE.projectionMatrix);
  const drawn: Drawn = { calls: 0, triangles: [] };
  const visit = (object: THREE.Object3D) => {
    if (!object.visible) return;
    const mesh = object as THREE.Mesh;
    if (mesh.isMesh && (!mesh.frustumCulled || frustum.intersectsObject(mesh))) {
      const { geometry, material, matrixWorld } = mesh;
      const total = (geometry.index ?? geometry.getAttribute("position")).count;
      const groups = Array.isArray(material)
        ? geometry.groups.map((g) => ({ ...g, material: material[g.materialIndex ?? 0] }))
        : [{ start: 0, count: total, material }];
      for (const group of groups) {
        drawn.calls++;
        for (let i = group.start; i < group.start + group.count; i += 3) {
          const triangle = readTriangle(geometry, i, matrixWorld);
          if (triangle) drawn.triangles.push(`${colorOf(group.material)} ${triangle}`);
        }
      }
    }
    for (const child of object.children) visit(child);
  };
  visit(root);
  drawn.triangles.sort();
  return drawn;
}

function readTriangle(
  geometry: THREE.BufferGeometry,
  first: number,
  matrix: THREE.Matrix4,
): string | null {
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix);
  const round = (v: THREE.Vector3) =>
    v.toArray().map((c) => (Math.round(c * 1e3) / 1e3 + 0).toFixed(3));
  const corners = [0, 1, 2].map((c) => {
    const vertex = geometry.index ? geometry.index.getX(first + c) : first + c;
    const position = new THREE.Vector3().fromBufferAttribute(
      geometry.getAttribute("position"),
      vertex,
    );
    const normal = new THREE.Vector3().fromBufferAttribute(geometry.getAttribute("normal"), vertex);
    return `${round(position.applyMatrix4(matrix))}/${round(normal.applyMatrix3(normalMatrix).normalize())}`;
  });
  if (new Set(corners).size < 3) return null; // nothing to see
  if (matrix.determinant() < 0) corners.reverse();
  // Start at the smallest corner; the order of the others tells the front.
  const start = corners.indexOf([...corners].sort()[0] as string);
  return [0, 1, 2].map((i) => corners[(start + i) % 3]).join(" ");
}

function colorOf(material: THREE.Material | undefined): string {
  const { color, emissive } = material as THREE.MeshStandardMaterial;
  return `${color.getHexString()}+${emissive.getHexString()}`;
}

function find(root: THREE.Object3D, primPath: string): THREE.Mesh {
  let found: THREE.Object3D | undefined;
  root.traverse((object) => {
    if (object.userData.primPath === primPath) found = object;
  });
  if (!found) throw new Error(`no object for ${primPath}`);
  return found as THREE.Mesh;
}

describe("MergedMeshes", () => {
  let robot: ThreeUsdRobot;
  let before: Drawn;
  beforeEach(async () => {
    robot = await new ThreeUsdRobotLoader({ loadSceneGeometry: true }).parse(CELL);
    before = draw(robot);
  });

  it("draws the same triangles in fewer calls", () => {
    const merged = new MergedMeshes(robot);
    const after = draw(robot);
    expect(after.triangles).toEqual(before.triangles);
    // base, boom, steel scenery, lamp tube; the crate and the pane have no equal.
    expect(merged.meshes).toHaveLength(4);
    expect([before.calls, after.calls]).toEqual([10, 6]);
  });

  it("keeps following the joints", () => {
    new MergedMeshes(robot);
    robot.setJointValue("swing", 0.7);
    const after = draw(robot);
    expect(after.calls).toBe(6);
    expect(after.triangles).not.toEqual(before.triangles);

    const { triangles } = after;
    robot.traverse((object) => {
      if ((object as { boundingSphere?: unknown }).boundingSphere) object.visible = true;
    });
    const merged = new MergedMeshes(robot); // nothing left to take over
    expect(merged.meshes).toHaveLength(0);
    expect(draw(robot).triangles).toEqual(triangles);
  });

  it("picks the prims, not the merged meshes", () => {
    new MergedMeshes(robot);
    robot.updateMatrixWorld(true);
    const down = new THREE.Vector3(0, -1, 0);
    const over = (x: number, z: number) =>
      new THREE.Raycaster(new THREE.Vector3(x, 3, z), down).intersectObject(robot, true);
    expect(over(2.7, 0.6).map((hit) => hit.object.userData.primPath)).toEqual([
      "/Cell/Pallet/plate",
    ]);
    const hit = pickLink(robot, new THREE.Raycaster(new THREE.Vector3(0.63, 3, 0.01), down));
    expect(hit?.primPath).toBe("/Cell/Arm/boom/tip");
  });

  it("draws a highlighted link by itself for as long as it is highlighted", () => {
    new MergedMeshes(robot);
    highlightLink(robot, "boom", { color: 0xff0000 });
    const tinted = draw(robot);
    expect(tinted.calls).toBe(6 + 2);
    expect(tinted.triangles).toHaveLength(before.triangles.length);
    expect(tinted.triangles).not.toEqual(before.triangles);

    restoreLinkMaterials(robot, "boom");
    expect(draw(robot)).toEqual({ calls: 6, triangles: before.triangles });

    setLinkMaterial(robot, "base", new THREE.MeshStandardMaterial({ color: 0x00ff00 }));
    const painted = draw(robot).triangles.filter((t) => t.startsWith("00ff00"));
    expect(painted).toHaveLength(24);
  });

  it("releases what is about to move, and absorbs it where it ends up", () => {
    const merged = new MergedMeshes(robot);
    const pallet = find(robot, "/Cell/Pallet");
    merged.release(pallet);
    expect(draw(robot)).toEqual({ calls: 8, triangles: before.triangles });

    pallet.matrix.setPosition(2, 1, 0);
    pallet.matrixWorldNeedsUpdate = true;
    const moved = draw(robot);
    expect(moved.triangles).not.toEqual(before.triangles);
    merged.update(); // released prims stay released
    expect(draw(robot)).toEqual(moved);

    merged.absorb(pallet);
    expect(draw(robot)).toEqual({ calls: 6, triangles: moved.triangles });
  });

  it("follows prims that were moved or hidden in place", () => {
    const merged = new MergedMeshes(robot);
    const plate = find(robot, "/Cell/Pallet/plate");
    plate.matrix.setPosition(0, 7, 0);
    plate.matrixWorldNeedsUpdate = true;
    merged.update();
    const heights = draw(robot).triangles.filter((t) => t.includes(",7.000,"));
    expect(heights).toHaveLength(2);

    plate.visible = false;
    merged.update();
    expect(draw(robot).triangles).toHaveLength(before.triangles.length - 2);
    plate.visible = true;
    expect(draw(robot).triangles).toHaveLength(before.triangles.length); // by itself, until …
    merged.update();
    expect(draw(robot).calls).toBe(6);
  });

  it("hides with the visual meshes of the robot", () => {
    new MergedMeshes(robot);
    robot.showVisual = false;
    const steel = draw(robot).triangles.length;
    robot.showVisual = true;
    expect(draw(robot).triangles).toEqual(before.triangles);
    expect(steel).toBeLessThan(before.triangles.length);
  });

  it("splits large sets into parts that lie together", () => {
    const row = new THREE.Group();
    const box = new THREE.BoxGeometry(1, 1, 1); // 24 vertices
    for (let i = 0; i < 40; i++) {
      const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial());
      mesh.position.set(((i * 17) % 40) * 2, 0, 0);
      row.add(mesh);
    }
    const all = draw(row);
    const merged = new MergedMeshes(row, { maxVertices: 240 });
    expect(draw(row).triangles).toEqual(all.triangles);
    expect(merged.meshes).toHaveLength(4);
    for (const { geometry } of merged.meshes) {
      geometry.computeBoundingBox();
      expect(geometry.boundingBox?.getSize(new THREE.Vector3()).x).toBeCloseTo(19); // ten in a row
    }
  });

  it("leaves alone what has to be drawn by itself", () => {
    const box = new THREE.BoxGeometry();
    const plain = () => new THREE.Mesh(box, new THREE.MeshStandardMaterial());
    type Plain = ReturnType<typeof plain>;
    const pair = (change?: (mesh: Plain) => void) => {
      const group = new THREE.Group().add(plain(), plain());
      for (const mesh of group.children) change?.(mesh as Plain);
      return new MergedMeshes(group).meshes.length;
    };
    expect(pair()).toBe(1);
    const reasons: ((mesh: Plain) => void)[] = [
      (mesh) => mesh.material.setValues({ transparent: true }),
      ({ material }) => Object.assign(material, { onBeforeCompile: () => {} }),
      (mesh) => Object.assign(mesh, { onBeforeRender: () => {} }),
      (mesh) => Object.assign(mesh, { visible: false }),
      (mesh) => Object.assign(mesh.userData, { kind: "collision" }),
    ];
    for (const reason of reasons) expect(pair(reason)).toBe(0);

    const kept = plain();
    const group = new THREE.Group().add(plain(), plain(), kept);
    new MergedMeshes(group, { exclude: [kept] });
    expect(draw(group).calls).toBe(2);
  });

  it("tells materials apart by everything that shows", () => {
    const box = new THREE.BoxGeometry();
    const image = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const count = (a: THREE.MeshStandardMaterialParameters, b = a) => {
      const meshes = [a, b].map((p) => new THREE.Mesh(box, new THREE.MeshStandardMaterial(p)));
      return new MergedMeshes(new THREE.Group().add(...meshes)).meshes.length;
    };
    expect(count({ roughness: 0.4, name: "a" }, { roughness: 0.4, name: "b" })).toBe(1);
    expect(count({ roughness: 0.4 }, { roughness: 0.5 })).toBe(0);
    expect(count({ side: THREE.DoubleSide }, {})).toBe(0);
    // Clones of a texture share its image; the placement may differ.
    expect(count({ map: image }, { map: image.clone() })).toBe(1);
    const shifted = image.clone();
    shifted.offset.set(0.5, 0);
    expect(count({ map: image }, { map: shifted })).toBe(0);
  });

  it("does not change the export, and undoes everything on dispose", () => {
    const usda = serializeUsda(exportThreeUsdRobot(robot));
    const merged = new MergedMeshes(robot);
    expect(serializeUsda(exportThreeUsdRobot(robot))).toBe(usda);
    let objects = 0;
    robot.traverse(() => objects++);
    merged.dispose();
    expect(draw(robot)).toEqual(before);
    robot.traverse((object) => expect(object.userData.merged).toBeUndefined());
    expect(merged.meshes).toHaveLength(0);
    // Ready to be merged again.
    expect(new MergedMeshes(robot).meshes).toHaveLength(4);
    let again = 0;
    robot.traverse(() => again++);
    expect(again).toBe(objects);
  });
});
