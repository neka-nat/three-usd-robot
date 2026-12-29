import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { Stage, type TextureOptions, buildGprimObject } from "../src/index.js";
import { projectUvs } from "../src/three/uvProjection.js";

/** Each corner as [x, y, z, u, v]. */
function corners(geometry: THREE.BufferGeometry): number[][] {
  const position = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  return Array.from({ length: position.count }, (_, i) =>
    [position.getX(i), position.getY(i), position.getZ(i), uv.getX(i), uv.getY(i)].map(
      (value) => Math.round(value * 1e4) / 1e4 + 0,
    ),
  );
}

describe("projectUvs", () => {
  // What the matrices of `compute_cubic_transform` in the MDL SDK come down to.
  const SIDES: [string, number[], (x: number, y: number, z: number) => [number, number]][] = [
    ["+x", [1, 0, 0], (_x, y, z) => [y, z]],
    ["-x", [-1, 0, 0], (_x, y, z) => [-y, z]],
    ["+y", [0, 1, 0], (x, _y, z) => [-x, z]],
    ["-y", [0, -1, 0], (x, _y, z) => [x, z]],
    ["+z", [0, 0, 1], (x, y) => [x, y]],
    ["-z", [0, 0, -1], (x, y) => [-x, y]],
  ];

  it.each(SIDES)("casts from %s as MDL does", (_name, normal, expected) => {
    const box = new THREE.BoxGeometry(2, 4, 6).toNonIndexed();
    const normals = box.getAttribute("normal");
    const side = corners(projectUvs(box)).filter((_, i) =>
      normal.every((n, axis) => Math.round(normals.getComponent(i, axis)) === n),
    );
    expect(side).toHaveLength(6);
    for (const [x, y, z, u, v] of side) {
      const [eu, ev] = expected(x!, y!, z!);
      expect([u, v]).toEqual([eu + 0, ev + 0]);
    }
  });

  it("shows the same picture on both sides of a sheet", () => {
    const sheet = (flip: boolean) => {
      const plane = new THREE.PlaneGeometry(2, 2).translate(0, 0, 3);
      if (flip) plane.index!.array.reverse();
      return new Map(
        corners(projectUvs(plane)).map(([x, y, , u, v]) => [`${x},${y}`, `${u},${v}`]),
      );
    };
    expect(sheet(true)).toEqual(sheet(false));
  });

  it("measures in the space it is given", () => {
    const toWorld = new THREE.Matrix4().compose(
      new THREE.Vector3(10, 20, 5),
      new THREE.Quaternion(),
      new THREE.Vector3(3, 2, 1),
    );
    for (const [x, y, , u, v] of corners(projectUvs(new THREE.PlaneGeometry(2, 2), toWorld))) {
      expect([u, v]).toEqual([10 + 3 * x!, 20 + 2 * y!]);
    }
  });
});

describe("OmniPBR project_uvw", () => {
  const SCENE = (body: string) =>
    Stage.OpenFromString(`#usda 1.0
def Scope "Looks" {
    def Material "Paint" {
        token outputs:mdl:surface.connect = </Looks/Paint/Shader.outputs:out>
        def Shader "Shader" {
            uniform token info:implementationSource = "sourceAsset"
            uniform asset info:mdl:sourceAsset = @OmniPBR.mdl@
            uniform token info:mdl:sourceAsset:subIdentifier = "OmniPBR"
            asset inputs:diffuse_texture = @paint.png@
            bool inputs:project_uvw = true
            bool inputs:world_or_object = false
            int inputs:uv_space_index = 1
            float2 inputs:texture_scale = (0.5, 0.5)
            token outputs:out
        }
    }
}
${body}`);
  const build = (stage: Stage, path: string) => {
    const requested: (TextureOptions | undefined)[] = [];
    const mesh = buildGprimObject(stage.GetPrimAtPath(path)!, stage, {
      textureProvider: (_path, options) => {
        requested.push(options);
        return new THREE.Texture();
      },
    }) as THREE.Mesh;
    return { mesh, requested };
  };

  it("textures a mesh that has no coordinates of its own", () => {
    const stage = SCENE(`def Mesh "wall" {
        rel material:binding = </Looks/Paint>
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0, 1, 0), (0, 1, 3), (4, 1, 3), (4, 1, 0)]
    }`);
    const { mesh, requested } = build(stage, "/wall");
    for (const [x, , z, u, v] of corners(mesh.geometry)) expect([u, v]).toEqual([-x! + 0, z]);
    // The tiling stays with the texture, which reads the first set of coordinates.
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ transform: { scale: [0.5, 0.5] } });
    expect(requested[0]?.channel ?? 0).toBe(0);
  });

  it("projects the parametric solids, in world space when asked to", () => {
    const stage = SCENE(`def Cube "crate" {
        rel material:binding = </Looks/Paint>
        double size = 2
        double3 xformOp:translate = (100, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }`);
    const us = () => corners(build(stage, "/crate").mesh.geometry).map((corner) => corner[3]!);
    expect(Math.max(...us())).toBe(1);
    const world = Stage.OpenFromString(
      stage.ExportToString().replace("world_or_object = false", "world_or_object = true"),
    );
    const { mesh } = build(world, "/crate");
    const above = corners(mesh.geometry).filter(([, , z, , v]) => z === 1 && Math.abs(v!) === 1);
    expect(Math.max(...above.map((corner) => Math.abs(corner[3]!)))).toBe(101);
  });

  it("leaves the coordinates of the other materials alone", () => {
    const stage = SCENE(`def Mesh "two" {
        int[] faceVertexCounts = [3, 3]
        int[] faceVertexIndices = [0, 1, 2, 0, 2, 3]
        point3f[] points = [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]
        texCoord2f[] primvars:st = [(7, 7), (7, 7), (7, 7), (7, 7)] ( interpolation = "vertex" )
        def GeomSubset "painted" { int[] indices = [1]
            rel material:binding = </Looks/Paint>
        }
    }`);
    const { mesh } = build(stage, "/two");
    const [painted, rest] = mesh.geometry.groups;
    const all = corners(mesh.geometry);
    for (const [x, y, , u, v] of all.slice(painted!.start, painted!.count)) {
      expect([u, v]).toEqual([x, y]);
    }
    for (const [, , , u, v] of all.slice(rest!.start)) expect([u, v]).toEqual([7, 7]);
  });
});
