/** Splits the polygons of a mesh into triangles. */

import * as THREE from "three";
import type { Vec3 } from "../parser/ast.js";
import type { MaterialSubset } from "../schemas/usdGeom.js";

/** The triangles of a mesh, in terms of the corners of its polygons. */
export type Triangles = {
  /** Three per triangle: positions in `faceVertexIndices`. */
  corners: Uint32Array;
  /** The polygon that each triangle is a part of. */
  faces: Uint32Array;
  /**
   * With `materialBind` subsets, the run of corners of each: `materialIndex`
   * counts the subsets, and the faces of no subset come last.
   */
  groups: { start: number; count: number; materialIndex: number }[];
};

export type MeshTopology = {
  points: Vec3[];
  counts: number[];
  indices: number[];
  /** The mesh winds its faces clockwise (`orientation = "leftHanded"`). */
  leftHanded: boolean;
};

/** Triangulate every face, subset by subset. The result winds counter-clockwise. */
export function triangulateFaces(mesh: MeshTopology, subsets: MaterialSubset[] = []): Triangles {
  const { points, counts, indices, leftHanded } = mesh;
  const starts = new Uint32Array(counts.length);
  let cornerCount = 0;
  let triangleCount = 0;
  for (const [face, count] of counts.entries()) {
    starts[face] = cornerCount;
    cornerCount += count;
    triangleCount += Math.max(count - 2, 0);
  }

  const corners = new Uint32Array(triangleCount * 3);
  const faces = new Uint32Array(triangleCount);
  let used = 0;
  const emit = (face: number) => {
    const start = starts[face]!;
    const add = (a: number, b: number, c: number) => {
      faces[used / 3] = face;
      corners[used++] = start + a;
      corners[used++] = start + (leftHanded ? c : b);
      corners[used++] = start + (leftHanded ? b : c);
    };
    const count = counts[face]!;
    const split = count > 3 ? splitConcave(points, indices, start, count) : null;
    if (split) for (const [a, b, c] of split) add(a!, b!, c!);
    else for (let k = 2; k < count; k++) add(0, k - 1, k);
  };

  const groups: Triangles["groups"] = [];
  const group = (materialIndex: number, emitFaces: () => void) => {
    const start = used;
    emitFaces();
    if (used > start) groups.push({ start, count: used - start, materialIndex });
  };
  const claimed = new Uint8Array(counts.length);
  for (const [index, subset] of subsets.entries()) {
    group(index, () => {
      for (const face of subset.faces) {
        if (face < 0 || face >= counts.length || claimed[face]) continue;
        claimed[face] = 1;
        emit(face);
      }
    });
  }
  group(subsets.length, () => {
    for (let face = 0; face < counts.length; face++) if (!claimed[face]) emit(face);
  });

  return {
    corners: corners.subarray(0, used),
    faces: faces.subarray(0, used / 3),
    groups: subsets.length > 0 ? groups : [],
  };
}

/** Share of a polygon's area that a triangle may be turned over by rounding. */
const FLAT = 1e-6;

/**
 * The triangles of a polygon that a fan from its first corner would not cover
 * correctly, or `null` when the fan does — every convex polygon, and most others.
 */
function splitConcave(
  points: Vec3[],
  indices: number[],
  start: number,
  count: number,
): number[][] | null {
  const corner = (k: number) => points[indices[start + k]!] ?? ORIGIN;

  // The fan's triangles add up to the normal of the polygon (twice its area long).
  const normal: Vec3 = [0, 0, 0];
  for (let k = 2; k < count; k++) {
    const n = triangleNormal(corner(0), corner(k - 1), corner(k));
    normal[0] += n[0];
    normal[1] += n[1];
    normal[2] += n[2];
  }
  const flat = -FLAT * dot(normal, normal);
  let k = 2;
  while (k < count && dot(triangleNormal(corner(0), corner(k - 1), corner(k)), normal) >= flat) k++;
  if (k === count) return null;
  if (count === 4) {
    return [
      [1, 2, 3],
      [1, 3, 0],
    ];
  }

  // Ear clipping in the coordinate plane that the polygon faces most.
  const axis = normal.reduce((max, n, i) => (Math.abs(n) > Math.abs(normal[max]!) ? i : max), 0);
  const u = (axis + 1) % 3;
  const v = (axis + 2) % 3;
  const contour = Array.from({ length: count }, (_, i) => {
    return new THREE.Vector2(corner(i)[u], corner(i)[v]);
  });
  const triangles = THREE.ShapeUtils.triangulateShape([...contour], []);
  if (triangles.length === 0) return null;
  return triangles.map(([a, b, c]) => {
    const [p, q, r] = [contour[a!]!, contour[b!]!, contour[c!]!];
    const winding = (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    return winding * normal[axis]! < 0 ? [a!, c!, b!] : [a!, b!, c!];
  });
}

const ORIGIN: Vec3 = [0, 0, 0];

/** The normal of a triangle, twice its area long. */
function triangleNormal(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
