/**
 * Takes the sharpness off the edges of a mesh (M43).
 *
 * No edge of a real machine is perfectly sharp: sheet metal is bent, castings
 * have radii, machined parts are deburred, and each edge catches a thin line of
 * light. Here every smooth face of a mesh is drawn back a little from its sharp
 * edges, and the gap is closed by a narrow band. The band takes its normals from
 * the faces on either side, so the light runs over it as over a round edge.
 */

import * as THREE from "three";

export type RoundEdgesOptions = {
  /**
   * How far the faces are drawn back from their edges, in meters. Small or thin
   * parts get less, down to nothing where there is no room.
   */
  radius: number;
  /** Size of the geometry's units in meters along its axes (default 1, 1, 1). */
  scale?: THREE.Vector3;
  /** Edges where the surface turns by less than this many degrees stay (default 40). */
  minAngle?: number;
};

/** Largest radius, as a share of the diagonal of the whole mesh. */
const LARGEST_SHARE = 0.03;
/** Shading that turns less than this (cosine) runs smoothly over an edge. */
const SMOOTH = Math.cos(THREE.MathUtils.degToRad(10));
/** A corner is drawn back by this many radii at most, however pointed it is. */
const MITER_LIMIT = 4;
/** What a triangle keeps of its area at least. */
const LEAST_AREA = 0.05;
/** How often the radius is halved to make room before an edge is left sharp. */
const ATTEMPTS = 8;

/**
 * A copy of `source` with rounded edges, or `source` itself when it has none to
 * round. Attributes and groups are kept. Edges that only one triangle has, or
 * more than two share, stay as they are.
 */
export function roundEdges(
  source: THREE.BufferGeometry,
  options: RoundEdgesOptions,
): THREE.BufferGeometry {
  const mesh = readMesh(source, options.scale ?? new THREE.Vector3(1, 1, 1));
  const radius = Math.min(options.radius, mesh.diagonal * LARGEST_SHARE);
  if (!(radius > 0)) return source;

  const minAngle = THREE.MathUtils.degToRad(options.minAngle ?? 40);
  const twins = findTwins(mesh);
  const sharp = findSharpEdges(mesh, twins, Math.cos(minAngle));
  if (!sharp.includes(1)) return source;

  const wedges = findWedges(mesh, twins, sharp);
  const moves = findMoves(mesh, twins, sharp, wedges);
  const reach = findReach(mesh, wedges, moves, radius);
  return build(source, mesh, { twins, sharp, wedges, moves, reach });
}

/**
 * A mesh as triangle corners. Corner `c` belongs to triangle `⌊c / 3⌋`, and
 * edge `c` runs from it to the next corner of the triangle.
 */
type Mesh = {
  corners: number;
  /** The vertex of each corner. */
  vertex: Uint32Array;
  /** The point of each corner: vertices at the same place are one point. */
  point: Uint32Array;
  points: number;
  /** Where each corner lies, in meters. */
  position: Float64Array;
  /** The normal of each triangle; zero for one without an area. */
  normal: Float64Array;
  /** Twice the area of each triangle. */
  area: Float64Array;
  /** The shading normal of each corner. */
  shading: Float32Array;
  diagonal: number;
  scale: THREE.Vector3;
};

const NONE = 0xffffffff;

function next(corner: number): number {
  return corner % 3 === 2 ? corner - 2 : corner + 1;
}

function previous(corner: number): number {
  return corner % 3 === 0 ? corner + 2 : corner - 1;
}

function readMesh(geometry: THREE.BufferGeometry, scale: THREE.Vector3): Mesh {
  const { index } = geometry;
  const positions = geometry.getAttribute("position");
  const normals = geometry.getAttribute("normal");
  const corners = Math.floor((index ?? positions).count / 3) * 3;
  const vertex = new Uint32Array(corners);
  const position = new Float64Array(corners * 3);
  const shading = new Float32Array(corners * 3);
  const { points, count } = weld(positions);
  const point = new Uint32Array(corners);
  const bounds = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let c = 0; c < corners; c++) {
    const i = index ? index.getX(c) : c;
    vertex[c] = i;
    point[c] = points[i] as number;
    bounds.expandByPoint(v.fromBufferAttribute(positions, i).multiply(scale));
    v.toArray(position, c * 3);
    // Normals scale the other way round, or slanted faces would tilt.
    if (normals)
      v.fromBufferAttribute(normals, i)
        .divide(scale)
        .normalize()
        .toArray(shading, c * 3);
  }

  const normal = new Float64Array(corners);
  const area = new Float64Array(corners / 3);
  const [a, b, c, n] = [0, 1, 2, 3].map(() => new THREE.Vector3()) as FourVectors;
  for (let t = 0; t < corners; t += 3) {
    crossOf(
      a.fromArray(position, t * 3),
      b.fromArray(position, t * 3 + 3),
      c.fromArray(position, t * 3 + 6),
      n,
    );
    area[t / 3] = n.length();
    n.normalize().toArray(normal, t);
    if (!normals) for (let k = 0; k < 3; k++) n.toArray(shading, (t + k) * 3);
  }
  const diagonal = bounds.isEmpty() ? 0 : bounds.getSize(v).length();
  return {
    corners,
    vertex,
    point,
    points: count,
    position,
    normal,
    area,
    shading,
    diagonal,
    scale,
  };
}

type FourVectors = [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];

/** The normal of a triangle, as long as twice its area. Changes `b` and `c`. */
function crossOf(
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  target: THREE.Vector3,
): THREE.Vector3 {
  return target.crossVectors(b.sub(a), c.sub(a));
}

/** Vertices closer than this share of the diagonal count as one point: seams are rarely exact. */
const SAME_PLACE = 1e-6;

/** Number the places where vertices lie; seams and hard edges have several in one place. */
function weld(positions: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): {
  points: Uint32Array;
  count: number;
} {
  const total = positions.count;
  const bounds = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < total; i++) bounds.expandByPoint(v.fromBufferAttribute(positions, i));
  const step = Math.max(bounds.getSize(v).length() * SAME_PLACE, Number.MIN_VALUE);
  const cells = new Int32Array(total * 3);
  for (let i = 0; i < total; i++) {
    v.fromBufferAttribute(positions, i).sub(bounds.min).divideScalar(step).round();
    v.toArray(cells, i * 3);
  }
  const slots = 1 << Math.ceil(Math.log2(total * 2 + 1));
  const table = new Uint32Array(slots).fill(NONE);
  const points = new Uint32Array(total);
  let count = 0;
  for (let i = 0; i < total; i++) {
    const x = cells[i * 3] as number;
    const y = cells[i * 3 + 1] as number;
    const z = cells[i * 3 + 2] as number;
    let hash = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d);
    for (let slot = (hash ^ (hash >>> 13)) & (slots - 1); ; slot = (slot + 1) & (slots - 1)) {
      const other = table[slot] as number;
      if (other === NONE) {
        table[slot] = i;
        points[i] = count++;
        break;
      }
      if (cells[other * 3] === x && cells[other * 3 + 1] === y && cells[other * 3 + 2] === z) {
        points[i] = points[other] as number;
        break;
      }
    }
  }
  return { points, count };
}

/** For each edge the one that runs back along it in the neighboring triangle, if there is just one. */
function findTwins({ corners, point, points, area }: Mesh): Uint32Array {
  // The edges that leave each point, as a linked list.
  const first = new Uint32Array(points).fill(NONE);
  const following = new Uint32Array(corners).fill(NONE);
  for (let c = 0; c < corners; c++) {
    if (area[Math.floor(c / 3)] === 0) continue;
    following[c] = first[point[c] as number] as number;
    first[point[c] as number] = c;
  }
  const only = (from: number, to: number): number => {
    if (from === to) return NONE;
    let found = NONE;
    for (let c = first[from] as number; c !== NONE; c = following[c] as number) {
      if (point[next(c)] !== to) continue;
      if (found !== NONE) return NONE;
      found = c;
    }
    return found;
  };
  const twins = new Uint32Array(corners).fill(NONE);
  for (let c = 0; c < corners; c++) {
    if (area[Math.floor(c / 3)] === 0) continue;
    const from = point[c] as number;
    const to = point[next(c)] as number;
    const twin = only(to, from);
    if (twin !== NONE && only(from, to) === c) twins[c] = twin;
  }
  return twins;
}

/** Edges where the surface turns, and its shading with it. */
function findSharpEdges(
  { corners, normal, shading }: Mesh,
  twins: Uint32Array,
  minCosine: number,
): Uint8Array {
  const sharp = new Uint8Array(corners);
  for (let c = 0; c < corners; c++) {
    const twin = twins[c] as number;
    if (twin === NONE || twin < c) continue;
    const face = Math.floor(c / 3) * 3;
    if (dot(normal, face, normal, Math.floor(twin / 3) * 3) > minCosine) continue;
    const smooth =
      dot(shading, c * 3, shading, next(twin) * 3) > SMOOTH &&
      dot(shading, next(c) * 3, shading, twin * 3) > SMOOTH;
    if (smooth) continue;
    sharp[c] = 1;
    sharp[twin] = 1;
  }
  return sharp;
}

function dot(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number): number {
  return (
    (a[i] as number) * (b[j] as number) +
    (a[i + 1] as number) * (b[j + 1] as number) +
    (a[i + 2] as number) * (b[j + 2] as number)
  );
}

/**
 * The corners around a point fall into wedges, parted by the sharp edges.
 * Returns the wedge of each corner, named after one of its corners.
 */
function findWedges({ corners }: Mesh, twins: Uint32Array, sharp: Uint8Array): Uint32Array {
  const parent = new Uint32Array(corners);
  for (let c = 0; c < corners; c++) parent[c] = c;
  const find = (corner: number): number => {
    let c = corner;
    while (parent[c] !== c) {
      parent[c] = parent[parent[c] as number] as number;
      c = parent[c] as number;
    }
    return c;
  };
  for (let c = 0; c < corners; c++) {
    const twin = twins[c] as number;
    if (twin === NONE || twin < c || sharp[c]) continue;
    parent[find(c)] = find(next(twin));
    parent[find(next(c))] = find(twin);
  }
  return parent.map((_, c) => find(c));
}

/**
 * Where each wedge goes, for a radius of 1: away from the sharp edges on its two
 * sides by the same distance, or along an open edge, which stays in line. Three
 * numbers for each wedge, at the corner it is named after; zero to stay.
 */
function findMoves(
  { corners, position, normal }: Mesh,
  twins: Uint32Array,
  sharp: Uint8Array,
  wedges: Uint32Array,
): Float32Array {
  /** Directions in the surface, square to the sharp edges at the wedge: the sum of all, */
  const sums = new Float32Array(corners * 3);
  /** the first one, */
  const firsts = new Float32Array(corners * 3);
  /** and how many there are. */
  const sides = new Uint8Array(corners);
  const v = new THREE.Vector3();
  const along = new THREE.Vector3();
  const face = new THREE.Vector3();
  const add = (wedge: number, { x, y, z }: THREE.Vector3) => {
    if (sides[wedge] === 0) along.toArray(firsts, wedge * 3);
    v.fromArray(sums, wedge * 3)
      .set(v.x + x, v.y + y, v.z + z)
      .toArray(sums, wedge * 3);
    if ((sides[wedge] as number) < 3) sides[wedge] = (sides[wedge] as number) + 1;
  };
  const direction = (from: number, to: number) =>
    along.fromArray(position, to * 3).sub(v.fromArray(position, from * 3));
  for (let c = 0; c < corners; c++) {
    if (!sharp[c]) continue;
    face.fromArray(normal, c - (c % 3));
    along.crossVectors(face, direction(c, next(c))).normalize();
    add(wedges[c] as number, along);
    add(wedges[next(c)] as number, along);
  }
  for (let c = 0; c < corners; c++) {
    // An edge with the same wedge on both sides ends there, and tapers off.
    if (sharp[c] && wedges[c] === wedges[next(twins[c] as number)]) sides[wedges[c] as number] = 0;
  }

  const moves = new Float32Array(corners * 3);
  const settle = (wedge: number, move: THREE.Vector3) => {
    move.clampLength(0, MITER_LIMIT).toArray(moves, wedge * 3);
  };
  for (let wedge = 0; wedge < corners; wedge++) {
    // More than two sides: triangles that touch in a point only.
    if (sides[wedge] === 1) settle(wedge, v.fromArray(sums, wedge * 3));
    if (sides[wedge] !== 2) continue;
    // With a and b for the two sides, |a + b|² / 2 = 1 + a·b: small for a needle.
    v.fromArray(sums, wedge * 3);
    const share = v.lengthSq() / 2;
    if (share > 1e-3) settle(wedge, v.divideScalar(share));
  }
  for (let c = 0; c < corners; c++) {
    if (twins[c] !== NONE) continue;
    for (const [here, there] of [
      [c, next(c)],
      [next(c), c],
    ] as const) {
      const wedge = wedges[here] as number;
      if (sides[wedge] !== 1) continue;
      direction(here, there).normalize();
      const share = along.dot(face.fromArray(firsts, wedge * 3));
      if (share > 0.2) settle(wedge, along.divideScalar(share));
    }
  }
  return moves;
}

/** How far each point can go, up to `radius`, before a triangle at it turns over. */
function findReach(
  { corners, point, points, position, normal, area }: Mesh,
  wedges: Uint32Array,
  moves: Float32Array,
  radius: number,
): Float64Array {
  const reach = new Float64Array(points).fill(radius);
  const at = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] as const;
  const moved = (corner: number, target: THREE.Vector3) => {
    const move = (wedges[corner] as number) * 3;
    const far = reach[point[corner] as number] as number;
    return target.set(
      (position[corner * 3] as number) + far * (moves[move] as number),
      (position[corner * 3 + 1] as number) + far * (moves[move + 1] as number),
      (position[corner * 3 + 2] as number) + far * (moves[move + 2] as number),
    );
  };
  const turned = new THREE.Vector3();
  const face = new THREE.Vector3();
  /** Whether a triangle has turned over, or nearly. */
  const isCrowded = (t: number): boolean => {
    crossOf(moved(t, at[0]), moved(t + 1, at[1]), moved(t + 2, at[2]), turned);
    return turned.dot(face.fromArray(normal, t)) < LEAST_AREA * (area[t / 3] as number);
  };

  let check: Iterable<number> = trianglesOf(corners, area);
  let atPoint: ((p: number) => Iterable<number>) | null = null;
  // Ends at the latest when no point of a crowded triangle moves any more.
  for (let attempt = 0; ; attempt++) {
    const crowded = new Set<number>();
    for (const t of check) {
      if (!isCrowded(t)) continue;
      for (let c = t; c < t + 3; c++) crowded.add(point[c] as number);
    }
    if (crowded.size === 0) return reach;
    // The other triangles at these points have to be looked at again.
    atPoint ??= trianglesByPoint(corners, point, points, area);
    const again = new Set<number>();
    for (const p of crowded) {
      reach[p] = attempt < ATTEMPTS ? (reach[p] as number) / 2 : 0;
      for (const t of atPoint(p)) again.add(t);
    }
    check = again;
  }
}

/** The first corner of each triangle that has an area. */
function* trianglesOf(corners: number, area: Float64Array): Generator<number> {
  for (let t = 0; t < corners; t += 3) if (area[t / 3] !== 0) yield t;
}

/** Looks up the triangles around a point. */
function trianglesByPoint(
  corners: number,
  point: Uint32Array,
  points: number,
  area: Float64Array,
): (p: number) => Uint32Array {
  const ends = new Uint32Array(points + 1);
  for (let c = 0; c < corners; c++)
    ends[point[c] as number] = (ends[point[c] as number] as number) + 1;
  let total = 0;
  for (let p = 0; p <= points; p++) {
    total += ends[p] as number;
    ends[p] = total;
  }
  const list = new Uint32Array(corners);
  for (let c = 0; c < corners; c++) {
    const p = point[c] as number;
    ends[p] = (ends[p] as number) - 1;
    list[ends[p] as number] = c - (c % 3);
  }
  // After filling from the back, `ends` holds where each list starts.
  return (p) => list.subarray(ends[p], ends[p + 1]).filter((t) => area[t / 3] !== 0);
}

type Rounding = {
  twins: Uint32Array;
  sharp: Uint8Array;
  wedges: Uint32Array;
  moves: Float32Array;
  reach: Float64Array;
};

/** The faces drawn back, the bands between them, and a patch wherever three or more bands meet. */
function build(
  source: THREE.BufferGeometry,
  mesh: Mesh,
  { twins, sharp, wedges, moves, reach }: Rounding,
): THREE.BufferGeometry {
  const { corners, vertex, point, position } = mesh;
  const names = Object.keys(source.attributes);
  const plain = names.every((name) => name === "position" || name === "normal");
  const moved = (corner: number): boolean => {
    const move = (wedges[corner] as number) * 3;
    return (
      (reach[point[corner] as number] as number) > 0 &&
      (moves[move] !== 0 || moves[move + 1] !== 0 || moves[move + 2] !== 0)
    );
  };

  // New vertices. The shape comes from one corner, the rest (texture coordinates, …) from another.
  const shapes: number[] = [];
  const looks: number[] = [];
  const add = (shape: number, look: number): number => {
    looks.push(look);
    return shapes.push(shape) - 1;
  };
  const firstOf = new Uint32Array(source.getAttribute("position").count).fill(NONE);
  const following: number[] = [];
  /** The vertex of a corner; corners of one wedge go on sharing theirs. */
  const placed = (corner: number): number => {
    const v = vertex[corner] as number;
    for (let i = firstOf[v] as number; i !== NONE; i = following[i] as number) {
      if (wedges[shapes[i] as number] === wedges[corner]) return i;
    }
    const i = add(corner, corner);
    following[i] = firstOf[v] as number;
    firstOf[v] = i;
    return i;
  };
  /** The same place and normal, colored like the face at `look`. */
  const dressed = (corner: number, look: number): number => {
    if (plain) return placed(corner);
    const i = add(corner, look);
    following[i] = NONE;
    return i;
  };

  const groups = source.groups.length > 0 ? source.groups : [{ start: 0, count: corners }];
  const index: number[] = [];
  const ends: number[] = [];
  const patched = new Set<number>();
  for (const { start, count } of groups) {
    const from = Math.floor(start / 3) * 3;
    const end = Math.min(from + count, corners);
    for (let c = from; c < end; c++) index.push(placed(c));
    for (let c = from; c < end; c++) {
      const twin = twins[c] as number;
      if (!sharp[c]) continue;
      if (c < twin) {
        // From this side of the edge (c → d) over to the other one (twin runs d → c).
        const d = next(c);
        const across = dressed(next(twin), c);
        if (moved(c) || moved(next(twin))) index.push(placed(d), placed(c), across);
        if (moved(d) || moved(twin)) index.push(placed(d), across, dressed(twin, d));
      }
      if (patched.has(point[c] as number)) continue;
      patched.add(point[c] as number);
      const around = wedgesAround(c, twins, sharp);
      for (let i = 2; i < around.length; i++) {
        index.push(placed(c), dressed(around[i - 1] as number, c), dressed(around[i] as number, c));
      }
    }
    ends.push(index.length);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.name = source.name;
  for (const name of names) {
    const from = source.getAttribute(name);
    const size = from.itemSize;
    const array = new Float32Array(shapes.length * size);
    const sources = name === "position" || name === "normal" || name === "tangent" ? shapes : looks;
    for (let i = 0; i < sources.length; i++) {
      const v = vertex[sources[i] as number] as number;
      for (let k = 0; k < size; k++) array[i * size + k] = from.getComponent(v, k);
    }
    geometry.setAttribute(name, new THREE.BufferAttribute(array, size));
  }
  const places = geometry.getAttribute("position").array as Float32Array;
  const v = new THREE.Vector3();
  const move = new THREE.Vector3();
  for (let i = 0; i < shapes.length; i++) {
    const corner = shapes[i] as number;
    if (!moved(corner)) continue;
    move.fromArray(moves, (wedges[corner] as number) * 3);
    v.fromArray(position, corner * 3).addScaledVector(
      move,
      reach[point[corner] as number] as number,
    );
    v.divide(mesh.scale).toArray(places, i * 3);
  }
  geometry.setIndex(index);
  if (source.groups.length > 0) {
    for (const [i, group] of source.groups.entries()) {
      const start = ends[i - 1] ?? 0;
      geometry.addGroup(start, (ends[i] as number) - start, group.materialIndex);
    }
  }
  return geometry;
}

/**
 * One corner of each wedge around the point of `corner`, in the order of the
 * outline of the patch that joins them; empty where the surface does not close
 * around the point. `corner` starts a sharp edge.
 */
function wedgesAround(corner: number, twins: Uint32Array, sharp: Uint8Array): number[] {
  const found: number[] = [];
  let c = corner;
  do {
    if (sharp[c]) found.push(c);
    // The edge that enters the point in this triangle leads to the neighbor there.
    c = twins[previous(c)] as number;
    if (c === NONE || found.length > 64) return [];
  } while (c !== corner);
  return found;
}
