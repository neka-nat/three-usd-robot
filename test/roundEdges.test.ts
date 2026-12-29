import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { roundEdges } from "../src/helpers/roundEdges.js";

/** Triangles as three points each, in meters. */
function triangles(geometry: THREE.BufferGeometry, scale = new THREE.Vector3(1, 1, 1)) {
  const position = geometry.getAttribute("position");
  const index = geometry.getIndex();
  const count = (index ?? position).count;
  const out: THREE.Vector3[][] = [];
  for (let c = 0; c < count; c += 3) {
    out.push(
      [c, c + 1, c + 2].map((i) =>
        new THREE.Vector3()
          .fromBufferAttribute(position, index ? index.getX(i) : i)
          .multiply(scale),
      ),
    );
  }
  return out;
}

const key = (v: THREE.Vector3) =>
  v
    .toArray()
    .map((x) => Math.round(x * 1e6) + 0)
    .join();

/** Edges that do not have exactly one partner running the other way. */
function looseEdges(geometry: THREE.BufferGeometry): number {
  const edges = new Map<string, number>();
  for (const corners of triangles(geometry)) {
    for (let k = 0; k < 3; k++) {
      const a = key(corners[k] as THREE.Vector3);
      const b = key(corners[(k + 1) % 3] as THREE.Vector3);
      edges.set(`${a}|${b}`, (edges.get(`${a}|${b}`) ?? 0) + 1);
    }
  }
  return [...edges].filter(([edge, n]) => {
    const [a, b] = edge.split("|");
    return n !== 1 || edges.get(`${b}|${a}`) !== 1;
  }).length;
}

function volume(geometry: THREE.BufferGeometry): number {
  const cross = new THREE.Vector3();
  return triangles(geometry).reduce(
    (sum, [a, b, c]) =>
      sum +
      (a as THREE.Vector3).dot(cross.crossVectors(b as THREE.Vector3, c as THREE.Vector3)) / 6,
    0,
  );
}

/** The smallest cosine between a triangle and the normals its corners are shaded with. */
function worstShading(geometry: THREE.BufferGeometry): number {
  const normal = geometry.getAttribute("normal");
  const index = geometry.getIndex() as THREE.BufferAttribute;
  let worst = 1;
  for (const [t, [a, b, c]] of triangles(geometry).entries()) {
    const face = new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3());
    for (let k = 0; k < 3; k++) {
      const shading = new THREE.Vector3().fromBufferAttribute(normal, index.getX(t * 3 + k));
      worst = Math.min(worst, face.dot(shading));
    }
  }
  return worst;
}

/** An L profile, 40 × 40 × 10 mm legs, 100 mm long. */
function angleBar(): THREE.BufferGeometry {
  const shape = new THREE.Shape(
    [
      [0, 0],
      [0.04, 0],
      [0.04, 0.01],
      [0.01, 0.01],
      [0.01, 0.04],
      [0, 0.04],
    ].map(([x, y]) => new THREE.Vector2(x, y)),
  );
  return new THREE.ExtrudeGeometry(shape, { depth: 0.1, bevelEnabled: false });
}

describe("roundEdges", () => {
  it("closes a box with a band along each edge and a triangle at each corner", () => {
    const box = new THREE.BoxGeometry(0.1, 0.2, 0.3);
    const rounded = roundEdges(box, { radius: 0.002 });
    expect(triangles(rounded)).toHaveLength(12 + 12 * 2 + 8);
    expect(looseEdges(rounded)).toBe(0);

    // The faces stay in their planes and only become smaller.
    rounded.computeBoundingBox();
    box.computeBoundingBox();
    expect(rounded.boundingBox?.equals(box.boundingBox as THREE.Box3)).toBe(true);
    const largest = Math.max(
      ...triangles(rounded).map(([a, b, c]) => new THREE.Triangle(a, b, c).getArea()),
    );
    expect(largest).toBeCloseTo((0.196 * 0.296) / 2, 8);

    // It lost a little volume (chamfers of 2 mm), and every triangle faces outward.
    const chamfers = 4 * (0.1 + 0.2 + 0.3) * (0.002 ** 2 / 2);
    expect(volume(rounded)).toBeCloseTo(0.1 * 0.2 * 0.3 - chamfers, 7);
    expect(worstShading(rounded)).toBeGreaterThan(0.5);
    // Beside the vertices of the faces there are only those that carry the texture across.
    expect(rounded.getAttribute("uv")).toBeDefined();
  });

  it("shades the flat faces flat, and the bands from one face to the other", () => {
    const rounded = roundEdges(new THREE.BoxGeometry(1, 1, 1), { radius: 0.01 });
    const normal = rounded.getAttribute("normal");
    for (let i = 0; i < normal.count; i++) {
      const n = new THREE.Vector3().fromBufferAttribute(normal, i);
      expect(Math.max(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z))).toBe(1);
    }
  });

  it("measures the radius in meters on scaled boxes", () => {
    // What a UsdGeomCube with a scale looks like: 2 × 0.05 × 1 m.
    const scale = new THREE.Vector3(2, 0.05, 1);
    const rounded = roundEdges(new THREE.BoxGeometry(1, 1, 1), { radius: 0.003, scale });
    const xs = new Set<number>();
    const ys = new Set<number>();
    for (const corner of triangles(rounded, scale).flat()) {
      xs.add(+Math.abs(corner.x).toFixed(5));
      ys.add(+Math.abs(corner.y).toFixed(5));
    }
    expect([...xs].sort()).toEqual([0.997, 1]);
    expect([...ys].sort()).toEqual([0.022, 0.025]);
  });

  it("rounds the rims of a cylinder and leaves its side alone", () => {
    const cylinder = new THREE.CylinderGeometry(0.05, 0.05, 0.1, 32);
    const rounded = roundEdges(cylinder, { radius: 0.001 });
    expect(triangles(rounded)).toHaveLength(triangles(cylinder).length + 2 * 32 * 2);
    expect(looseEdges(rounded)).toBe(0);
    expect(worstShading(rounded)).toBeGreaterThan(0.6);
    const side = triangles(rounded)
      .flat()
      .filter((p) => Math.hypot(p.x, p.z) > 0.04995);
    expect(Math.max(...side.map((p) => p.y))).toBeCloseTo(0.049, 6);
  });

  it("fills the inner edge of an angle bar as well", () => {
    const bar = angleBar();
    const rounded = roundEdges(bar, { radius: 0.002 });
    expect(looseEdges(rounded)).toBe(0);
    expect(worstShading(rounded)).toBeGreaterThan(0.25);
    // Five edges along the bar lose a corner, the inner one gains it.
    const profile = 0.04 * 0.01 + 0.03 * 0.01 - (5 - 1) * (0.002 ** 2 / 2);
    const middle = triangles(rounded)
      .flat()
      .filter((p) => p.z > 0.0019 && p.z < 0.0021)
      .map((p) => [+p.x.toFixed(5), +p.y.toFixed(5)].join());
    expect(new Set(middle)).toContain("0.012,0.01");
    expect(new Set(middle)).toContain("0.01,0.012");
    expect(volume(rounded)).toBeGreaterThan(profile * 0.096);
    expect(volume(rounded)).toBeLessThan(volume(bar));
  });

  it("takes less off thin plates and small parts, and never turns a face over", () => {
    const plate = roundEdges(new THREE.BoxGeometry(0.2, 0.001, 0.2), { radius: 0.002 });
    expect(looseEdges(plate)).toBe(0);
    expect(worstShading(plate)).toBeGreaterThan(0.5);
    const heights = triangles(plate)
      .flat()
      .map((p) => Math.abs(p.y));
    expect(Math.min(...heights)).toBeCloseTo(0.00025, 8); // half of it is left standing

    const tiny = roundEdges(new THREE.BoxGeometry(0.01, 0.01, 0.01), { radius: 0.002 });
    const inset =
      0.005 -
      Math.min(
        ...triangles(tiny)
          .flat()
          .map((p) => Math.abs(p.x)),
      );
    expect(inset).toBeCloseTo(0.03 * Math.sqrt(3) * 0.01, 6);
  });

  it("returns smooth and flat geometry as it is", () => {
    const sphere = new THREE.SphereGeometry(1, 24, 16);
    expect(roundEdges(sphere, { radius: 0.01 })).toBe(sphere);
    const sheet = new THREE.PlaneGeometry(1, 1, 4, 4);
    expect(roundEdges(sheet, { radius: 0.01 })).toBe(sheet);
    const box = new THREE.BoxGeometry(1, 1, 1);
    expect(roundEdges(box, { radius: 0 })).toBe(box);
    expect(
      roundEdges(new THREE.BufferGeometry().copy(box), { radius: 0.01, minAngle: 91 }),
    ).not.toBe(box);
    const empty = new THREE.BufferGeometry();
    empty.setAttribute("position", new THREE.Float32BufferAttribute([], 3));
    expect(roundEdges(empty, { radius: 0.01 })).toBe(empty);
  });

  it("does not round what is shaded as one surface", () => {
    // Six sides with shared normals stand for a round bar.
    const bar = new THREE.CylinderGeometry(0.05, 0.05, 0.1, 6, 1, true);
    expect(roundEdges(bar, { radius: 0.001 })).toBe(bar);
    const nut = new THREE.CylinderGeometry(0.05, 0.05, 0.1, 6, 1, true).toNonIndexed();
    nut.computeVertexNormals();
    expect(triangles(roundEdges(nut, { radius: 0.001 }))).toHaveLength(6 * 2 + 6 * 2);
  });

  it("keeps an open rim in line", () => {
    // A box without a lid: the walls end where they did.
    const box = new THREE.BoxGeometry(0.1, 0.1, 0.1);
    const index = [...(box.index as THREE.BufferAttribute).array];
    box.setIndex(index.filter((_, i) => Math.floor(i / 6) !== 2)); // without +y
    const rounded = roundEdges(box, { radius: 0.002 });
    const top = triangles(rounded)
      .flat()
      .filter((p) => p.y > 0.0499);
    expect(top.length).toBeGreaterThan(0);
    for (const p of top) expect(p.y).toBeCloseTo(0.05, 7);
    expect(looseEdges(rounded)).toBe(2 * 4); // four walls, four bands
    expect(worstShading(rounded)).toBeGreaterThan(0.5);
  });

  it("keeps groups, texture coordinates and vertices that are shared", () => {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const rounded = roundEdges(box, { radius: 0.01 });
    expect(rounded.groups.map((g) => g.materialIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    const total = (rounded.index as THREE.BufferAttribute).count;
    expect(rounded.groups.reduce((sum, g) => sum + g.count, 0)).toBe(total);
    expect(
      rounded.groups.every(
        (g, i, all) => i === 0 || g.start === (all[i - 1]?.start ?? 0) + (all[i - 1]?.count ?? 0),
      ),
    ).toBe(true);

    // A band is colored like the face it was started from: no jump across the atlas.
    const uv = rounded.getAttribute("uv");
    const index = rounded.index as THREE.BufferAttribute;
    for (const group of rounded.groups) {
      for (let c = group.start; c < group.start + group.count; c++) {
        const [u, v] = [uv.getX(index.getX(c)), uv.getY(index.getX(c))];
        expect([0, 1]).toContain(u);
        expect([0, 1]).toContain(v);
      }
    }

    const bare = new THREE.BoxGeometry(1, 1, 1);
    bare.deleteAttribute("uv");
    bare.clearGroups();
    // Nothing to carry across: the bands share the vertices of the faces.
    expect(roundEdges(bare, { radius: 0.01 }).getAttribute("position").count).toBe(24);
    expect(roundEdges(bare, { radius: 0.01 }).groups).toHaveLength(0);
  });

  it("tapers off where a crease runs out", () => {
    // A disc pulled up at one point of its rim: a crease from there to the center.
    const heights = [0.7, 0.1, 0, 0, 0, 0, 0, 0.1];
    const rim = heights.map((height, i) => {
      const angle = (i * Math.PI) / 4;
      return new THREE.Vector3(Math.cos(angle), Math.sin(angle), height);
    });
    const points = rim.flatMap((p, i) => [
      new THREE.Vector3(),
      p,
      rim[(i + 1) % 8] as THREE.Vector3,
    ]);
    const disc = new THREE.BufferGeometry().setFromPoints(points);
    disc.computeVertexNormals();
    const rounded = roundEdges(disc, { radius: 0.01 });
    // One band, closed by a single triangle: its other end is a point.
    expect(triangles(rounded)).toHaveLength(8 + 1);
    const at = triangles(rounded).flat();
    expect(at.filter((p) => p.length() < 1e-9)).toHaveLength(8 + 1);
    expect(at.some((p) => p.distanceTo(rim[0] as THREE.Vector3) < 1e-6)).toBe(false);
    // The rim is open there: it slides along itself.
    const line = new THREE.Line3(rim[0], rim[1]);
    const moved = at.filter((p) => p.distanceTo(rim[0] as THREE.Vector3) < 0.05 && p.y > 0);
    expect(moved.length).toBeGreaterThan(0);
    for (const p of moved) {
      const nearest = line.closestPointToPoint(p, true, new THREE.Vector3());
      expect(nearest.distanceTo(p)).toBeLessThan(1e-6);
    }
  });

  it("joins vertices that only nearly meet", () => {
    // sin(2π) is not 0: the first and the last column of three's cylinders are apart.
    const nut = new THREE.CylinderGeometry(0.05, 0.05, 0.1, 6).toNonIndexed();
    nut.computeVertexNormals();
    expect(looseEdges(roundEdges(nut, { radius: 0.001 }))).toBe(0);
  });
});
