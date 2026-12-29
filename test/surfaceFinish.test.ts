import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { MergedMeshes } from "../src/helpers/MergedMeshes.js";
import { SurfaceFinish, surfaceKindOf } from "../src/helpers/SurfaceFinish.js";
import { createFinishTextures } from "../src/helpers/finishTextures.js";
import { ThreeUsdRobotLoader } from "../src/three/ThreeUsdRobotLoader.js";
import { type SurfaceKind, surfaceKindOfName } from "../src/three/surfaceKind.js";

function material(name: string, options: THREE.MeshStandardMaterialParameters = {}) {
  const result = new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0, ...options });
  result.name = name;
  return result;
}

/** A box of 0.4 × 0.2 × 0.1 m, one meter up. */
function part(surface: THREE.Material, name = "part"): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.2, 0.1), surface);
  mesh.name = name;
  mesh.position.y = 1;
  mesh.userData.kind = "visual";
  return mesh;
}

function sceneOf(...meshes: THREE.Mesh[]): THREE.Group {
  const root = new THREE.Group();
  root.add(...meshes);
  return root;
}

describe("surfaceKindOfName", () => {
  it.each<[string, SurfaceKind | null | undefined]>([
    ["darkSteel", "metal"],
    ["Aluminum_Brushed", "metal"],
    ["opaque__metal__painted_yellow_a01", "paint"],
    ["m_opaque__plastic__black_a01", "plastic"],
    ["Plastic_ABS_08", "plastic"],
    ["conveyor_belt", "rubber"],
    ["T_Concrete_Floor", "concrete"],
    ["Carpaint_Solid", "paint"],
    ["WoodPallet", null],
    ["trans__glass__camera", null],
    ["steel_sign_label", null],
    ["rusty_iron", null],
    ["Material_0_008", undefined],
    ["robotOrange", undefined],
    // Whole words only: no iron in the environment, no plastic in absolute.
    ["environment", undefined],
    ["AbsoluteWhite", undefined],
  ])("%s → %s", (name, kind) => {
    expect(surfaceKindOfName(name)).toBe(kind);
  });
});

describe("surfaceKindOf", () => {
  it("goes by what SimReady states, then the name, then the metalness", () => {
    const stated = material("Aluminum_Part");
    stated.userData.simready = { base: "aluminum", coating: "paint" };
    expect(surfaceKindOf(stated)).toBe("paint");
    stated.userData.simready = { base: "aluminum" };
    expect(surfaceKindOf(stated)).toBe("metal");
    stated.userData.simready = { base: "clear_glass" };
    expect(surfaceKindOf(stated)).toBeNull();
    stated.userData.simready = { base: "something_new" };
    expect(surfaceKindOf(stated)).toBeNull();

    expect(surfaceKindOf(material("belt", { metalness: 1 }))).toBe("rubber");
    expect(surfaceKindOf(material("Material_3", { metalness: 1 }))).toBe("metal");
    expect(surfaceKindOf(material("Material_3", { metalness: 0.4 }))).toBe("paint");
  });

  it("leaves surfaces alone that have textures, glow or let light through", () => {
    const texture = new THREE.Texture();
    for (const map of ["map", "normalMap", "roughnessMap", "metalnessMap"] as const) {
      expect(surfaceKindOf(material("steel", { [map]: texture }))).toBeNull();
    }
    expect(surfaceKindOf(material("steel", { emissive: 0xffffff }))).toBeNull();
    expect(surfaceKindOf(material("steel", { transparent: true, opacity: 0.4 }))).toBeNull();
    const window = new THREE.MeshPhysicalMaterial({ transmission: 1 });
    expect(surfaceKindOf(window)).toBeNull();
  });
});

describe("createFinishTextures", () => {
  const kinds: SurfaceKind[] = ["paint", "metal", "plastic", "rubber", "concrete"];

  it.each(kinds)("%s repeats without a seam and keeps the averages", (kind) => {
    const { normalMap, roughnessMap, roughness, slope } = createFinishTextures(kind);
    const read = (texture: THREE.Texture) =>
      texture.image as { data: Uint8Array; width: number; height: number };

    // Level on average, with bumps that use the range of the bytes.
    const { data, width, height } = read(normalMap);
    for (const channel of [0, 1]) {
      let sum = 0;
      let squares = 0;
      for (let i = channel; i < data.length; i += 4) {
        const x = (data[i] as number) / 127.5 - 1;
        sum += x;
        squares += x * x;
      }
      expect(Math.abs(sum / (data.length / 4))).toBeLessThan(0.01);
      expect(squares).toBeGreaterThan(0);
    }
    expect(slope).toBeGreaterThan(0.02);
    expect(slope).toBeLessThan(0.4);

    // The step across the border is like any other.
    const shade = read(roughnessMap);
    const at = (x: number, y: number) => shade.data[(y * shade.width + x) * 4] as number;
    let border = 0;
    let inside = 0;
    for (let y = 0; y < shade.height; y++) {
      border += Math.abs(at(0, y) - at(shade.width - 1, y));
      inside += Math.abs(at(40, y) - at(39, y));
    }
    expect(border).toBeLessThan(inside * 2 + shade.height);
    expect([width, height]).toEqual([512, 512]);

    // factor × map leaves the authored roughness where it was.
    let mean = 0;
    for (let i = 0; i < shade.data.length; i += 4) mean += shade.data[i] as number;
    mean /= (shade.data.length / 4) * 255;
    expect(mean * roughness).toBeCloseTo(1, 1);
  });

  it("is the same every time, and different from kind to kind", () => {
    const [a, b, c] = [
      createFinishTextures("paint"),
      createFinishTextures("paint"),
      createFinishTextures("rubber"),
    ].map(({ normalMap }) => (normalMap.image as { data: Uint8Array }).data);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });
});

describe("SurfaceFinish", () => {
  it("adds bumps and smudges, laid out in meters, and rounds the edges", () => {
    const paint = material("robotOrange", { color: 0xe2661b });
    const mesh = part(paint);
    const root = sceneOf(mesh);
    root.scale.setScalar(0.01); // a stage in centimeters
    mesh.scale.setScalar(100);
    const finish = new SurfaceFinish(root);

    expect([...finish.kinds]).toEqual([[paint, "paint"]]);
    expect(paint.normalMap).not.toBeNull();
    expect(paint.roughnessMap).not.toBeNull();
    expect(paint.map).toBeNull();
    expect(paint.roughness).toBeGreaterThan(0.4);

    const { geometry } = mesh;
    const position = geometry.getAttribute("position");
    const uv = geometry.getAttribute("uv");
    let spread = 0;
    for (let i = 0; i < uv.count; i++) spread = Math.max(spread, Math.abs(uv.getX(i)));
    expect(spread).toBeCloseTo(0.2, 6); // half of 0.4 m
    // 12 triangles, a band of two for each edge, one at each corner.
    expect((geometry.index as THREE.BufferAttribute).count / 3).toBe(12 + 24 + 8);
    const xs = new Set(
      Array.from({ length: position.count }, (_, i) => Math.abs(position.getX(i))),
    );
    expect([...xs].map((x) => +x.toFixed(5)).sort()).toEqual([0.198, 0.2]);
  });

  it("puts everything back", () => {
    const concrete = material("concrete", { color: 0x8d8d88 });
    const window = material("glass", { transparent: true, opacity: 0.3 });
    const meshes = [part(concrete, "floor"), part(window, "window")];
    const geometries = meshes.map((mesh) => mesh.geometry);
    const before = [concrete.toJSON(), window.toJSON()].map(({ metadata, ...rest }) => rest);
    const finish = new SurfaceFinish(sceneOf(...meshes));
    expect(concrete.map).not.toBeNull();
    expect(meshes[0]?.geometry).not.toBe(geometries[0]);
    // Glass keeps its material and its geometry.
    expect(meshes[1]?.geometry).toBe(geometries[1]);

    finish.dispose();
    expect(meshes.map((mesh) => mesh.geometry)).toEqual(geometries);
    const after = [concrete.toJSON(), window.toJSON()].map(({ metadata, ...rest }) => rest);
    expect(after).toEqual(before);
    expect(finish.kinds.size).toBe(0);
  });

  it("can be told what to do with a material", () => {
    const [a, b, c] = [material("a"), material("b"), material("c")];
    const finish = new SurfaceFinish(sceneOf(part(a), part(b), part(c)), {
      kindOf: ({ name }) => (name === "a" ? "rubber" : name === "b" ? null : undefined),
    });
    expect(Object.fromEntries([...finish.kinds].map(([m, kind]) => [m.name, kind]))).toEqual({
      a: "rubber",
      c: "paint",
    });
  });

  it("does the bumps and the edges on their own", () => {
    const [mesh, other] = [part(material("a")), part(material("a"))];
    new SurfaceFinish(sceneOf(mesh), { edgeRadius: 0 });
    expect((mesh.geometry.index as THREE.BufferAttribute).count).toBe(36);
    expect((mesh.material as THREE.MeshStandardMaterial).normalMap).not.toBeNull();
    new SurfaceFinish(sceneOf(other), { strength: 0 });
    expect((other.geometry.index as THREE.BufferAttribute).count).toBe(132);
    expect((other.material as THREE.MeshStandardMaterial).normalMap).toBeNull();
  });

  it("projects only the parts that get a finish, where a mesh has several materials", () => {
    const textured = material("poster", { map: new THREE.Texture() });
    const paint = material("paint");
    const mesh = part(paint);
    mesh.material = [textured, paint, paint, paint, paint, paint];
    const uv = mesh.geometry.getAttribute("uv");
    const own = new Set(Array.from({ length: 4 }, (_, i) => `${uv.getX(i)},${uv.getY(i)}`));
    new SurfaceFinish(sceneOf(mesh), { edgeRadius: 0 });
    const { geometry } = mesh;
    const [first, second] = geometry.groups;
    const index = geometry.index as THREE.BufferAttribute;
    const at = (corner: number) => {
      const i = index.getX(corner);
      const uvs = geometry.getAttribute("uv");
      return `${uvs.getX(i)},${uvs.getY(i)}`;
    };
    for (let c = 0; c < 6; c++) expect(own).toContain(at((first?.start ?? 0) + c));
    const projected = Array.from({ length: 6 }, (_, c) => at((second?.start ?? 0) + c));
    expect(projected.some((value) => !own.has(value))).toBe(true);
  });

  it("skips collision shapes, and gives merged meshes the new geometry", () => {
    const paint = material("paint");
    const collider = part(paint, "collider");
    collider.userData.kind = "collision";
    const root = sceneOf(part(paint, "a"), part(paint, "b"), collider);
    const shape = collider.geometry;
    const finish = new SurfaceFinish(root);
    expect(collider.geometry).toBe(shape);
    const merged = new MergedMeshes(root);
    expect(merged.meshes).toHaveLength(1);
    const count = () =>
      ((merged.meshes[0] as THREE.Mesh).geometry.index as THREE.BufferAttribute).count;
    expect(count()).toBe(2 * 132);
    // Taken back while merged: the prims draw themselves, as they are now.
    finish.dispose();
    const [a] = root.children as THREE.Mesh[];
    expect((a as { boundingSphere?: THREE.Sphere }).boundingSphere).toBeUndefined();
  });

  it("covers instances", () => {
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material("steel"), 2);
    mesh.setMatrixAt(0, new THREE.Matrix4().makeScale(0.1, 0.1, 0.1));
    mesh.setMatrixAt(1, new THREE.Matrix4().makeScale(0.1, 0.1, 0.1));
    const root = new THREE.Group();
    root.add(mesh);
    new SurfaceFinish(root);
    const xs = mesh.geometry.getAttribute("position").array;
    // 2 mm on instances of 10 cm.
    expect([...new Set([...xs].map((x) => +Math.abs(x).toFixed(4)))].sort()).toEqual([0.48, 0.5]);
  });
});

describe("SimReady material descriptions", () => {
  it("are kept with the material", async () => {
    const robot = await new ThreeUsdRobotLoader({ loadSceneGeometry: true }).parse(`#usda 1.0
(
    defaultPrim = "World"
    metersPerUnit = 1
)
def Xform "World"
{
    def Cube "arm" (prepend apiSchemas = ["MaterialBindingAPI"])
    {
        rel material:binding = </World/Looks/Material_0>
    }
    def Cube "plain" (prepend apiSchemas = ["MaterialBindingAPI"])
    {
        rel material:binding = </World/Looks/Material_1>
    }
    def Scope "Looks"
    {
        def Material "Material_0"
        {
            custom token[] omni:simready:nonvisual:attributes = ["none"]
            custom token omni:simready:nonvisual:base = "aluminum"
            custom token omni:simready:nonvisual:coating = "paint"
            token outputs:surface.connect = </World/Looks/Material_0/Shader.outputs:surface>
            def Shader "Shader"
            {
                uniform token info:id = "UsdPreviewSurface"
                float inputs:metallic = 1
                token outputs:surface
            }
        }
        def Material "Material_1"
        {
            custom token[] omni:simready:nonvisual:attributes = ["none"]
            custom token omni:simready:nonvisual:base = "none"
            custom token omni:simready:nonvisual:coating = "none"
            token outputs:surface.connect = </World/Looks/Material_1/Shader.outputs:surface>
            def Shader "Shader"
            {
                uniform token info:id = "UsdPreviewSurface"
                token outputs:surface
            }
        }
    }
}
`);
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    robot.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh) materials.set(mesh.name, mesh.material as THREE.MeshStandardMaterial);
    });
    const arm = materials.get("arm") as THREE.MeshStandardMaterial;
    expect(arm.userData.simready).toEqual({ base: "aluminum", coating: "paint" });
    expect(surfaceKindOf(arm)).toBe("paint"); // although its metalness is 1
    expect(materials.get("plain")?.userData.simready).toBeUndefined();
  });
});
