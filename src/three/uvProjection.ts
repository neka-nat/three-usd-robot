/** Texture coordinates cast onto a mesh from six sides — OmniPBR's `project_uvw` (M42). */

import * as THREE from "three";

/** Whether a projection stays with the object or runs on from one object to the next. */
export type UvProjection = "object" | "world";

/** A run of triangle corners, like a geometry group. */
export type CornerRange = { start: number; count: number };

/** Surfaces seen from the origin at a flatter angle than this count as facing it. */
const EDGE_ON = 1e-4;

/** Marks the vertices of corners that keep their own coordinates. */
const UNTOUCHED = 6;

/**
 * A copy of the geometry with projected coordinates in `uv` for the given
 * corners (all of them by default); the rest keep theirs. `toSpace` takes
 * positions to the space of the projection. Vertices are only split where the
 * surface turns from one side of the cube to the next.
 *
 * This is `base::coordinate_projection` of MDL with `projection_cubic`, as
 * published in the MDL SDK, evaluated per triangle rather than per sample.
 */
export function projectUvs(
  source: THREE.BufferGeometry,
  toSpace: THREE.Matrix4 = new THREE.Matrix4(),
  ranges?: CornerRange[],
): THREE.BufferGeometry {
  const { index } = source;
  const position = source.getAttribute("position");
  const corners = (index ?? position).count;
  const vertexOf = (corner: number) => (index ? index.getX(corner) : corner);

  const sides = new Uint8Array(corners).fill(UNTOUCHED);
  const triangle = new THREE.Triangle();
  const normal = new THREE.Vector3();
  const centre = new THREE.Vector3();
  const normalToSpace = new THREE.Matrix3().getNormalMatrix(toSpace);
  for (const { start, count } of ranges ?? [{ start: 0, count: corners }]) {
    for (let i = start; i + 2 < start + count; i += 3) {
      triangle.setFromAttributeAndIndices(position, vertexOf(i), vertexOf(i + 1), vertexOf(i + 2));
      triangle.getNormal(normal).applyMatrix3(normalToSpace);
      // Both sides of a sheet get the same picture: look at it from the origin.
      triangle.getMidpoint(centre).applyMatrix4(toSpace);
      if (centre.dot(normal) < EDGE_ON * centre.length() * normal.length()) normal.negate();
      sides.fill(sideOf(normal), i, i + 3);
    }
  }

  // The vertices of the result: each one of the source, seen from one side.
  const from: number[] = [];
  const seen: number[] = [];
  const following: number[] = [];
  const first = new Int32Array(position.count).fill(-1);
  const indices = new Uint32Array(corners);
  for (let corner = 0; corner < corners; corner++) {
    const vertex = vertexOf(corner);
    const side = sides[corner] as number;
    let at = first[vertex] as number;
    while (at >= 0 && seen[at] !== side) at = following[at] as number;
    if (at < 0) {
      at = from.length;
      from.push(vertex);
      seen.push(side);
      following.push(first[vertex] as number);
      first[vertex] = at;
    }
    indices[corner] = at;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.name = source.name;
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, gather(attribute, from));
  }
  const uv = source.getAttribute("uv");
  const coordinates = new Float32Array(from.length * 2);
  const point = new THREE.Vector3();
  for (let i = 0; i < from.length; i++) {
    const vertex = from[i] as number;
    const side = seen[i] as number;
    if (side === UNTOUCHED) {
      if (uv) coordinates.set([uv.getX(vertex), uv.getY(vertex)], i * 2);
      continue;
    }
    point.fromBufferAttribute(position, vertex).applyMatrix4(toSpace);
    coordinates.set(project(point, side), i * 2);
  }
  geometry.setAttribute("uv", new THREE.BufferAttribute(coordinates, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  for (const { start, count, materialIndex } of source.groups) {
    geometry.addGroup(start, count, materialIndex);
  }
  return geometry;
}

/** The side of the cube a direction points through: +x, −x, +y, −y, +z, −z. */
function sideOf({ x, y, z }: THREE.Vector3): number {
  const [ax, ay, az] = [Math.abs(x), Math.abs(y), Math.abs(z)];
  if (ax >= ay && ax >= az) return x > 0 ? 0 : 1;
  if (ay >= az) return y > 0 ? 2 : 3;
  return z < 0 ? 5 : 4;
}

/** The coordinates of a point on one side of the cube. */
function project({ x, y, z }: THREE.Vector3, side: number): [number, number] {
  if (side < 2) return [side === 0 ? y : -y, z];
  if (side < 4) return [side === 2 ? -x : x, z];
  return [side === 5 ? -x : x, y];
}

/** The given vertices of an attribute, as plain floats. */
function gather(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  vertices: number[],
): THREE.BufferAttribute {
  const { itemSize } = attribute;
  const array = new Float32Array(vertices.length * itemSize);
  for (let i = 0; i < vertices.length; i++) {
    for (let k = 0; k < itemSize; k++) {
      array[i * itemSize + k] = attribute.getComponent(vertices[i] as number, k);
    }
  }
  return new THREE.BufferAttribute(array, itemSize);
}
