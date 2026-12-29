import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { Stage, buildMeshGeometry, stageGeometryProvider } from "../src/index.js";

const meshPrim = (body: string) =>
  Stage.OpenFromString(`#usda 1.0\ndef Mesh "m" {\n${body}\n}`).GetPrimAtPath("/m")!;
const geometryOf = (body: string) => buildMeshGeometry(meshPrim(body))!;

/** The triangles of a geometry as (area vector, centre). */
function triangles(
  geometry: THREE.BufferGeometry,
): { area: THREE.Vector3; centre: THREE.Vector3 }[] {
  const position = geometry.getAttribute("position");
  const index = geometry.getIndex();
  const count = index?.count ?? position.count;
  const corner = (i: number) =>
    new THREE.Vector3().fromBufferAttribute(position, index ? index.getX(i) : i);
  return Array.from({ length: count / 3 }, (_, t) => {
    const [a, b, c] = [corner(3 * t), corner(3 * t + 1), corner(3 * t + 2)] as const;
    return {
      area: b.clone().sub(a).cross(c.clone().sub(a)).multiplyScalar(0.5),
      centre: a.clone().add(b).add(c).divideScalar(3),
    };
  });
}

const totalArea = (geometry: THREE.BufferGeometry) =>
  triangles(geometry).reduce((sum, { area }) => sum + area.length(), 0);

const normalsOf = (geometry: THREE.BufferGeometry) => {
  const normal = geometry.getAttribute("normal");
  return Array.from({ length: normal.count }, (_, i) =>
    new THREE.Vector3()
      .fromBufferAttribute(normal, i)
      .toArray()
      .map((v) => Math.round(v) + 0),
  );
};

describe("concave faces", () => {
  // An L, once from each corner: a fan only covers it from the inner one.
  const L = ["(0, 0, 0)", "(2, 0, 0)", "(2, 1, 0)", "(1, 1, 0)", "(1, 2, 0)", "(0, 2, 0)"];

  it.each(L.map((_, first) => first))("keeps the outline of an L from corner %i", (first) => {
    const points = [...L.slice(first), ...L.slice(0, first)].join(", ");
    const geometry = geometryOf(`
        int[] faceVertexCounts = [6]
        int[] faceVertexIndices = [0, 1, 2, 3, 4, 5]
        point3f[] points = [${points}]`);
    const parts = triangles(geometry);
    expect(parts).toHaveLength(4);
    expect(totalArea(geometry)).toBeCloseTo(3);
    for (const { area, centre } of parts) {
      expect(area.z).toBeGreaterThan(0); // all face the viewer
      expect(centre.x < 1 || centre.y < 1).toBe(true); // none in the notch
    }
  });

  it("splits a quad across its short diagonal", () => {
    // An arrowhead: the third corner points inward.
    const points = ["(0, 0, 0)", "(2, 2, 0)", "(0, 1, 0)", "(-2, 2, 0)"];
    for (let first = 0; first < 4; first++) {
      const geometry = geometryOf(`
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [${[...points.slice(first), ...points.slice(0, first)].join(", ")}]`);
      expect(totalArea(geometry)).toBeCloseTo(2);
      for (const { area } of triangles(geometry)) expect(area.z).toBeGreaterThan(0);
    }
  });

  it("keeps the first diagonal of flat and of folded quads", () => {
    const index = (height: number) =>
      Array.from(
        geometryOf(`
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, ${height}), (0, 1, 0)]`).getIndex()!.array,
      );
    expect(index(0)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(index(0.4)).toEqual([0, 1, 2, 0, 2, 3]);
  });

  it("faces the way its polygon does in every direction", () => {
    // The same L standing in each coordinate plane, seen from either side.
    const outline = [
      [0, 0],
      [2, 0],
      [2, 1],
      [1, 1],
      [1, 2],
      [0, 2],
    ] as const;
    for (let axis = 0; axis < 3; axis++) {
      for (const reverse of [false, true]) {
        const points = outline.map(([u, v]) => {
          const point = [0, 0, 0];
          point[(axis + 1) % 3] = u;
          point[(axis + 2) % 3] = v;
          return `(${point.join(", ")})`;
        });
        // Start at a corner that a fan does not work from.
        const order = [1, 2, 3, 4, 5, 0];
        const geometry = geometryOf(`
          int[] faceVertexCounts = [6]
          int[] faceVertexIndices = [${(reverse ? order.reverse() : order).join(", ")}]
          point3f[] points = [${points.join(", ")}]`);
        expect(totalArea(geometry)).toBeCloseTo(3);
        for (const { area } of triangles(geometry)) {
          expect(Math.sign(area.getComponent(axis))).toBe(reverse ? -1 : 1);
        }
      }
    }
  });

  it("does not trip over degenerate faces", () => {
    const geometry = geometryOf(`
        int[] faceVertexCounts = [5, 2, 4]
        int[] faceVertexIndices = [0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 9]
        point3f[] points = [(0, 0, 0), (1, 0, 0)]`);
    expect(geometry.getIndex()!.count).toBe((3 + 2) * 3);
  });
});

describe("normals per face and per mesh", () => {
  const TWO_FACES = `
        int[] faceVertexCounts = [3, 3]
        int[] faceVertexIndices = [0, 1, 2, 0, 2, 3]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]`;

  it("shades every face with its own normal", () => {
    const geometry = geometryOf(`${TWO_FACES}
        normal3f[] primvars:normals = [(1, 0, 0), (0, 1, 0)] ( interpolation = "uniform" )
        int[] primvars:normals:indices = [1, 0]`);
    expect(geometry.getAttribute("position").count).toBe(6);
    expect(normalsOf(geometry)).toEqual([...Array(3).fill([0, 1, 0]), ...Array(3).fill([1, 0, 0])]);
  });

  it("follows the faces through material subsets", () => {
    const geometry = geometryOf(`${TWO_FACES}
        normal3f[] normals = [(1, 0, 0), (0, 1, 0)] ( interpolation = "uniform" )
        def GeomSubset "second" { int[] indices = [1] }`);
    expect(geometry.groups).toEqual([
      { start: 0, count: 3, materialIndex: 0 },
      { start: 3, count: 3, materialIndex: 1 },
    ]);
    expect(normalsOf(geometry).slice(0, 3)).toEqual(Array(3).fill([0, 1, 0]));
  });

  it("uses one normal for all, but not a list that is too short", () => {
    const one = geometryOf(`${TWO_FACES}
        normal3f[] normals = [(0, 0, -1)] ( interpolation = "constant" )`);
    expect(one.getAttribute("position").count).toBe(4);
    expect(normalsOf(one)).toEqual(Array(4).fill([0, 0, -1]));

    const short = geometryOf(`${TWO_FACES}
        normal3f[] normals = [(0, 1, 0), (0, 1, 0)] ( interpolation = "vertex" )`);
    expect(normalsOf(short)).toEqual(Array(4).fill([0, 0, 1])); // computed instead
  });
});

describe("left-handed meshes", () => {
  const CLOCKWISE = `
        uniform token orientation = "leftHanded"
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0, 0, 0), (0, 1, 0), (1, 1, 0), (1, 0, 0)]`;

  it("shows its outside", () => {
    for (const layout of [
      "",
      'texCoord2f[] primvars:st = [(0, 0), (0, 1), (1, 1), (1, 0)] ( interpolation = "faceVarying" )',
    ]) {
      const geometry = geometryOf(`${CLOCKWISE}\n${layout}`);
      for (const { area } of triangles(geometry)) expect(area.z).toBeGreaterThan(0);
      for (const normal of normalsOf(geometry)) expect(normal).toEqual([0, 0, 1]);
    }
  });

  it("is exported right-handed", () => {
    const stage = Stage.OpenFromString(
      `#usda 1.0\ndef Xform "l" {\ndef Mesh "m" {${CLOCKWISE}}\n}`,
    );
    const [mesh] = stageGeometryProvider(stage)("l", {
      name: "l",
      primPath: "/l",
      visualPrims: ["/l/m"],
    });
    expect(mesh!.faceVertexIndices).toEqual([0, 3, 2, 1]);
  });
});
