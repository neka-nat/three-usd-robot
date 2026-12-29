/**
 * Draws meshes that never move against each other in a few calls (M41).
 *
 * A factory cell is hundreds of small prims that share a handful of looks, and
 * each prim costs a draw call per camera and per shadow map. Here the triangles
 * of meshes that look alike are copied into common buffers: one set for the
 * scenery, and one for each link of a robot, which goes on following its joint.
 *
 * The prims keep their objects, which are only skipped when drawing. Picking,
 * tree views, link highlights and the USD export work as they do without.
 */

import * as THREE from "three";
import type { LinkObject } from "../three/LinkObject.js";
import { ThreeUsdRobot } from "../three/ThreeUsdRobot.js";

export type MergedMeshesOptions = {
  /** Objects that go on drawing themselves, with all below them: what moves all the time. */
  exclude?: THREE.Object3D[];
  /**
   * Vertices per merged mesh at most (default 65535). Neighbors go together, so
   * a large hall falls into parts that are skipped while out of view.
   */
  maxVertices?: number;
};

/** A mesh whose drawing was taken over, and the state its copy was made in. */
type Source = {
  mesh: THREE.Mesh;
  /** What it stands still against: a link, a robot, or the root. */
  frame: THREE.Object3D;
  /** From the mesh to the frame. */
  matrix: THREE.Matrix4;
  material: THREE.Material | THREE.Material[];
  geometry: THREE.BufferGeometry;
  flags: string;
  /** Handed back by {@link MergedMeshes.release}. */
  released: boolean;
  /** Drawn by the merged meshes right now. */
  merged: boolean;
  parts: Part[];
};

/** The triangles of a source that share a material: all of them, or a geometry group. */
type Part = {
  source: Source;
  material: THREE.Material;
  start: number;
  count: number;
  /** The vertices it uses, when that is not all of them. */
  vertices: Uint32Array | null;
  vertexCount: number;
  /** Where its copy lies. */
  target: THREE.BufferGeometry | null;
  firstVertex: number;
  firstIndex: number;
};

/** An empty sphere: every camera and every light takes the mesh to be out of view. */
const NOWHERE = new THREE.Sphere(new THREE.Vector3(), Number.NEGATIVE_INFINITY);

/** Which instance draws a mesh, for helpers that change the mesh's material. */
const owners = new WeakMap<THREE.Object3D, MergedMeshes>();

/**
 * ```ts
 * const robot = await loader.loadAsync(url);
 * scene.add(robot);
 * const merged = new MergedMeshes(robot);
 *
 * merged.release(pallet); // draws itself again: move it, recolor it, …
 * merged.absorb(pallet); // back into the merged meshes, where it is now
 * merged.update(); // after moving or hiding prims in place
 * merged.dispose(); // everything draws itself again
 * ```
 *
 * Transparent meshes, hidden ones, collision shapes, and materials with shaders
 * of their own stay as they are. The copies take memory: about as much as the
 * vertex data of the prims they stand for.
 */
export class MergedMeshes {
  /** The merged meshes. Hide them for a renderer that does not cull, like a path tracer. */
  readonly meshes: THREE.Mesh[] = [];
  readonly #sources = new Map<THREE.Object3D, Source>();
  readonly #groups = new Map<THREE.Object3D, THREE.Group>();

  constructor(
    readonly root: THREE.Object3D,
    options: MergedMeshesOptions = {},
  ) {
    const alike = new Map<string, Part[]>();
    const looks = new Map<THREE.Material, Look | null>();
    for (const [mesh, frame] of candidates(root, new Set(options.exclude))) {
      const source = createSource(mesh, frame, looks);
      if (!source) continue;
      for (const part of source.parts) {
        const { key, attributes } = looks.get(part.material) as Look;
        const layout = attributes(mesh.geometry).map(([name, size]) => name + size);
        const bin = [frame.id, mesh.userData.kind, key, layout.join(), source.flags].join("|");
        const parts = alike.get(bin);
        if (parts) parts.push(part);
        else alike.set(bin, [part]);
      }
    }

    // A mesh is worth copying when any of its parts joins another mesh's.
    const maxVertices = options.maxVertices ?? 65535;
    const batches = [...alike.values()].flatMap((parts) => neighbors(parts, maxVertices));
    const joined = new Set(batches.filter((b) => b.length > 1).flatMap(sourcesOf));
    for (const batch of batches) {
      if (!joined.has((batch[0] as Part).source)) continue;
      const { material } = batch[0] as Part;
      this.#build(batch, looks.get(material) as Look);
    }
    for (const source of joined) {
      this.#sources.set(source.mesh, source);
      owners.set(source.mesh, this);
      setCulled(source.mesh, true);
    }
  }

  /** Follow prims that were moved, hidden, shown or given another material since. */
  update(): void {
    this.#follow(this.#sources.values());
  }

  /** Hand `object` and all below it back to their own drawing, until {@link absorb}. */
  release(object: THREE.Object3D): void {
    this.#setReleased(object, true);
  }

  /** Take over the drawing of a {@link release}d object again, as it looks now. */
  absorb(object: THREE.Object3D): void {
    this.#setReleased(object, false);
  }

  /** Remove the merged meshes; every prim draws itself again. */
  dispose(): void {
    for (const { mesh } of this.#sources.values()) {
      setCulled(mesh, false);
      owners.delete(mesh);
    }
    for (const mesh of this.meshes) mesh.geometry.dispose();
    for (const group of this.#groups.values()) group.removeFromParent();
    this.#sources.clear();
    this.#groups.clear();
    this.meshes.length = 0;
  }

  /** @internal The state of one mesh changed. */
  refresh(mesh: THREE.Object3D): void {
    const source = this.#sources.get(mesh);
    if (source) this.#follow([source]);
  }

  #setReleased(object: THREE.Object3D, released: boolean): void {
    const found: Source[] = [];
    object.traverse((child) => {
      const source = this.#sources.get(child);
      if (source) found.push(source);
    });
    for (const source of found) source.released = released;
    this.#follow(found);
  }

  /** Bring the copies of `sources` in line with their meshes. */
  #follow(sources: Iterable<Source>): void {
    const matrix = new THREE.Matrix4();
    const moved = new Set<THREE.BufferGeometry>();
    for (const source of sources) {
      const { mesh } = source;
      const merge =
        !source.released &&
        mesh.material === source.material &&
        mesh.geometry === source.geometry &&
        flagsOf(mesh) === source.flags &&
        relativeMatrix(mesh, source.frame, matrix);
      setCulled(mesh, merge);
      if (merge === source.merged && (!merge || matrix.equals(source.matrix))) continue;
      source.merged = merge;
      if (merge) source.matrix.copy(matrix);
      for (const part of source.parts) {
        writePart(part, merge);
        if (merge) moved.add(part.target as THREE.BufferGeometry);
      }
    }
    for (const geometry of moved) {
      geometry.computeBoundingSphere();
      geometry.boundingBox = null;
    }
  }

  /** One merged mesh for parts that look alike and stand in the same frame. */
  #build(parts: Part[], look: Look): void {
    const { source, material } = parts[0] as Part;
    let [vertices, indices] = [0, 0];
    const geometry = new THREE.BufferGeometry();
    for (const part of parts) {
      part.target = geometry;
      part.firstVertex = vertices;
      part.firstIndex = indices;
      vertices += part.vertexCount;
      indices += part.count;
    }
    for (const [name, size] of look.attributes(source.geometry)) {
      geometry.setAttribute(name, new THREE.Float32BufferAttribute(vertices * size, size));
    }
    const index = vertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    for (const part of parts) writePart(part, true);
    // All of it goes to the GPU the first time.
    for (const name of Object.keys(geometry.attributes)) {
      (geometry.getAttribute(name) as THREE.BufferAttribute).clearUpdateRanges();
    }
    geometry.index?.clearUpdateRanges();
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = material.name ? `merged_${material.name}` : "merged";
    mesh.userData.kind = source.mesh.userData.kind; // follows `robot.showVisual`
    mesh.castShadow = source.mesh.castShadow;
    mesh.receiveShadow = source.mesh.receiveShadow;
    mesh.renderOrder = source.mesh.renderOrder;
    mesh.layers.mask = source.mesh.layers.mask;
    mesh.matrixAutoUpdate = false;
    mesh.matrixWorldNeedsUpdate = true;
    mesh.raycast = () => {}; // the prims are what a ray hits
    this.meshes.push(mesh);
    this.#groupIn(source.frame).add(mesh);
  }

  #groupIn(frame: THREE.Object3D): THREE.Group {
    let group = this.#groups.get(frame);
    if (!group) {
      group = new THREE.Group();
      group.name = "merged";
      group.userData.merged = true;
      group.matrixAutoUpdate = false;
      group.matrixWorldNeedsUpdate = true;
      frame.add(group);
      this.#groups.set(frame, group);
    }
    return group;
  }
}

/** Tell the instance that draws `mesh`, if any, that its material was swapped. */
export function refreshMerged(mesh: THREE.Object3D): void {
  owners.get(mesh)?.refresh(mesh);
}

/** The visible meshes under `root` that can be copied, each with the frame it stands in. */
function* candidates(
  root: THREE.Object3D,
  exclude: Set<THREE.Object3D>,
): Generator<[THREE.Mesh, THREE.Object3D]> {
  const open: [object: THREE.Object3D, frame: THREE.Object3D][] = [[root, root]];
  for (let next = open.pop(); next; next = open.pop()) {
    const [object, outer] = next;
    if (exclude.has(object) || object.userData.merged) continue;
    if (!object.visible && object !== root) continue;
    const moves = (object as Partial<LinkObject>).isLinkObject || object instanceof ThreeUsdRobot;
    const frame = moves ? object : outer;
    if (isPlainMesh(object)) yield [object, frame];
    for (let i = object.children.length - 1; i >= 0; i--) {
      open.push([object.children[i] as THREE.Object3D, frame]);
    }
  }
}

function isPlainMesh(object: THREE.Object3D): object is THREE.Mesh {
  const mesh = object as THREE.Mesh & { [flag: string]: unknown };
  if (!mesh.isMesh || mesh.isInstancedMesh || mesh.isSkinnedMesh || mesh.isBatchedMesh) {
    return false;
  }
  const { kind } = mesh.userData;
  if (kind === "collision" || kind === "ghost" || owners.has(mesh)) return false;
  if (mesh.customDepthMaterial || mesh.customDistanceMaterial || !mesh.frustumCulled) return false;
  if (Object.hasOwn(mesh, "onBeforeRender")) return false;
  const { geometry } = mesh;
  return (
    geometry?.getAttribute("position") !== undefined &&
    Object.keys(geometry.morphAttributes).length === 0 &&
    geometry.drawRange.start === 0 &&
    geometry.drawRange.count === Number.POSITIVE_INFINITY
  );
}

function createSource(
  mesh: THREE.Mesh,
  frame: THREE.Object3D,
  looks: Map<THREE.Material, Look | null>,
): Source | null {
  const { geometry, material } = mesh;
  const source: Source = {
    mesh,
    frame,
    matrix: new THREE.Matrix4(),
    material,
    geometry,
    flags: flagsOf(mesh),
    released: false,
    merged: true,
    parts: [],
  };
  if (!relativeMatrix(mesh, frame, source.matrix)) return null;

  const total = (geometry.index ?? geometry.getAttribute("position")).count;
  const groups = Array.isArray(material)
    ? geometry.groups.map((group) => ({ ...group, material: material[group.materialIndex ?? 0] }))
    : [{ start: 0, count: total, material }];
  for (const { start, count, material } of groups) {
    if (!material) continue;
    let look = looks.get(material);
    if (look === undefined) {
      look = lookOf(material);
      looks.set(material, look);
    }
    if (!look) return null;
    const last = source.parts[source.parts.length - 1];
    const end = Math.min(start + count, total);
    if (end - start < 3) continue;
    // Subsets that follow each other with the same material are one part.
    if (last?.material === material && last.start + last.count === start) {
      last.count = end - last.start;
      continue;
    }
    source.parts.push({
      source,
      material,
      start,
      count: end - start,
      vertices: null,
      vertexCount: geometry.getAttribute("position").count,
      target: null,
      firstVertex: 0,
      firstIndex: 0,
    });
  }
  if (source.parts.length > 1) {
    for (const part of source.parts) {
      part.vertices = usedVertices(geometry, part);
      part.vertexCount = part.vertices.length;
    }
  }
  return source.parts.length > 0 ? source : null;
}

/** What has to be equal, besides the material, for two meshes to be drawn as one. */
function flagsOf(mesh: THREE.Mesh): string {
  return [mesh.castShadow, mesh.receiveShadow, mesh.renderOrder, mesh.layers.mask].join();
}

/** three culls by the sphere of the object when it has one, and picks by the geometry's. */
function setCulled(mesh: THREE.Mesh, culled: boolean): void {
  (mesh as { boundingSphere?: THREE.Sphere | undefined }).boundingSphere = culled
    ? NOWHERE
    : undefined;
}

/** From `mesh` to `frame`; false when the mesh is hidden or no longer below the frame. */
function relativeMatrix(mesh: THREE.Mesh, frame: THREE.Object3D, target: THREE.Matrix4): boolean {
  target.identity();
  for (let object: THREE.Object3D | null = mesh; object !== frame; object = object.parent) {
    if (!object?.visible) return false;
    if (object.matrixAutoUpdate) object.updateMatrix();
    target.premultiply(object.matrix);
  }
  return true;
}

function sourcesOf(parts: Part[]): Source[] {
  return parts.map((part) => part.source);
}

/** Split parts into batches of up to `maxVertices`, each of parts that lie close together. */
function neighbors(parts: Part[], maxVertices: number): Part[][] {
  const total = parts.reduce((sum, part) => sum + part.vertexCount, 0);
  if (total <= maxVertices) return [parts];

  const bounds = new THREE.Box3();
  const centers = parts.map(({ source: { geometry, matrix } }) => {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox as THREE.Box3;
    const center = box.getCenter(new THREE.Vector3()).applyMatrix4(matrix);
    bounds.expandByPoint(center);
    return center;
  });
  // Along a Morton curve, neighbors in the list are neighbors in space.
  const size = bounds.getSize(new THREE.Vector3());
  const step = (value: number, from: number, extent: number) =>
    extent > 0 ? Math.min(Math.floor(((value - from) / extent) * 1024), 1023) : 0;
  const order = centers.map((center, i): [code: number, part: Part] => {
    const x = step(center.x, bounds.min.x, size.x);
    const y = step(center.y, bounds.min.y, size.y);
    const z = step(center.z, bounds.min.z, size.z);
    return [spread(x) + spread(y) * 2 + spread(z) * 4, parts[i] as Part];
  });
  order.sort((a, b) => a[0] - b[0]);

  const batches: Part[][] = [];
  let room = 0;
  for (const [, part] of order) {
    if (part.vertexCount > room) {
      batches.push([]);
      room = maxVertices;
    }
    (batches[batches.length - 1] as Part[]).push(part);
    room -= part.vertexCount;
  }
  return batches;
}

/** Put two zero bits between each of the ten bits of `value`. */
function spread(value: number): number {
  let v = value;
  v = (v | (v << 16)) & 0x030000ff;
  v = (v | (v << 8)) & 0x0300f00f;
  v = (v | (v << 4)) & 0x030c30c3;
  return (v | (v << 2)) & 0x09249249;
}

/** The vertices that the triangles of `part` use, in ascending order. */
function usedVertices(geometry: THREE.BufferGeometry, { start, count }: Part): Uint32Array {
  const used = new Uint8Array(geometry.getAttribute("position").count);
  const { index } = geometry;
  let total = 0;
  for (let i = start; i < start + count; i++) {
    const vertex = index ? index.getX(i) : i;
    if (!used[vertex]) total++;
    used[vertex] = 1;
  }
  const vertices = new Uint32Array(total);
  let next = 0;
  for (let vertex = 0; vertex < used.length; vertex++) if (used[vertex]) vertices[next++] = vertex;
  return vertices;
}

const normalMatrix = new THREE.Matrix3();
const vector = new THREE.Vector3();

/** Copy a part into its merged mesh as it stands in the frame, or blank its triangles. */
function writePart(part: Part, shown: boolean): void {
  const { source, vertices, vertexCount, start, count, firstVertex, firstIndex } = part;
  const { geometry, matrix } = source;
  const target = part.target as THREE.BufferGeometry;
  const index = target.index as THREE.BufferAttribute;
  if (!shown) {
    (index.array as Uint16Array).fill(firstVertex, firstIndex, firstIndex + count);
    touch(index, firstIndex, count);
    return;
  }

  normalMatrix.getNormalMatrix(matrix);
  for (const name of Object.keys(target.attributes)) {
    const from = geometry.getAttribute(name);
    const to = target.getAttribute(name) as THREE.BufferAttribute;
    const out = to.array as Float32Array;
    const size = to.itemSize;
    // Plain floats are read directly, anything else (packed, interleaved) by the accessor.
    const plain =
      from instanceof THREE.BufferAttribute && !from.normalized && from.itemSize === size
        ? from.array
        : null;
    for (let i = 0; i < vertexCount; i++) {
      const vertex = vertices ? (vertices[i] as number) : i;
      const at = (firstVertex + i) * size;
      for (let c = 0; c < size; c++) {
        out[at + c] = plain ? (plain[vertex * size + c] as number) : from.getComponent(vertex, c);
      }
      if (name === "position") {
        vector.fromArray(out, at).applyMatrix4(matrix).toArray(out, at);
      } else if (name === "normal") {
        vector.fromArray(out, at).applyMatrix3(normalMatrix).normalize().toArray(out, at);
      }
    }
    touch(to, firstVertex * size, vertexCount * size);
  }

  let place: Uint32Array | null = null;
  if (vertices) {
    place = new Uint32Array(geometry.getAttribute("position").count);
    for (const [i, vertex] of vertices.entries()) place[vertex] = i;
  }
  const corners = index.array;
  // A mirrored mesh turns its triangles over; three flips the culling for it, here it has company.
  const mirrored = matrix.determinant() < 0;
  for (let i = 0; i < count; i++) {
    const from = start + (mirrored ? i - (i % 3) + (2 - (i % 3)) : i);
    const vertex = geometry.index ? geometry.index.getX(from) : from;
    corners[firstIndex + i] = firstVertex + (place ? (place[vertex] as number) : vertex);
  }
  touch(index, firstIndex, count);
}

/** Upload only what changed. */
function touch(attribute: THREE.BufferAttribute, start: number, count: number): void {
  attribute.addUpdateRange(start, count);
  attribute.needsUpdate = true;
}

/** A material as far as merging is concerned. */
type Look = {
  /** Equal for materials that draw alike. */
  key: string;
  /** The vertex attributes the material reads from a geometry, with their sizes. */
  attributes(geometry: THREE.BufferGeometry): [name: string, size: number][];
};

const BUILT_IN = [
  "MeshStandardMaterial",
  "MeshPhysicalMaterial",
  "MeshPhongMaterial",
  "MeshLambertMaterial",
  "MeshBasicMaterial",
  "MeshToonMaterial",
  "MeshMatcapMaterial",
  "MeshNormalMaterial",
];
const NOT_LOOKS = new Set(["uuid", "name", "userData", "version", "_listeners"]);

/** `null` for materials that need their mesh alone: sorted ones, and foreign shaders. */
function lookOf(material: THREE.Material): Look | null {
  const { transmission, displacementMap } = material as THREE.MeshPhysicalMaterial;
  if (material.transparent || transmission > 0 || !material.visible) return null;
  if (displacementMap) return null; // measured in the units of the mesh
  // A shader of the app's own may look at the object it draws.
  if (!BUILT_IN.includes(material.type) || Object.hasOwn(material, "onBeforeCompile")) return null;
  if ((material as { isNodeMaterial?: boolean }).isNodeMaterial) return null;

  const textures = new Set<THREE.Texture>();
  const parts = [identify(material.constructor)];
  for (const key of Object.keys(material).sort()) {
    if (NOT_LOOKS.has(key)) continue;
    parts.push(`${key}=${describe(material[key as keyof THREE.Material], textures)}`);
  }
  const names = ["position", "normal"];
  if (material.vertexColors) names.push("color");
  for (const { channel } of textures) {
    const name = channel > 0 ? `uv${channel}` : "uv";
    if (!names.includes(name)) names.push(name);
  }
  return {
    key: parts.join(";"),
    attributes: (geometry) =>
      names.flatMap((name): [string, number][] => {
        const attribute = geometry.getAttribute(name);
        return attribute ? [[name, attribute.itemSize]] : [];
      }),
  };
}

/** A text that is equal for equal values; what cannot be compared goes by identity. */
function describe(value: unknown, textures: Set<THREE.Texture>): string {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return String(value);
  }
  const texture = value as THREE.Texture;
  if (texture.isTexture) {
    textures.add(texture);
    if (texture.matrixAutoUpdate) texture.updateMatrix();
    return [
      identify(texture.source),
      ...texture.matrix.elements,
      texture.channel,
      texture.mapping,
      texture.wrapS,
      texture.wrapT,
      texture.magFilter,
      texture.minFilter,
      texture.anisotropy,
      texture.colorSpace,
      texture.flipY,
    ].join();
  }
  if (Array.isArray(value)) return `[${value.map((v) => describe(v, textures)).join()}]`;
  const { toArray } = value as { toArray?: () => unknown[] }; // colors, vectors, matrices
  if (typeof toArray === "function") return `(${toArray.call(value).join()})`;
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value).map(([k, v]) => `${k}:${describe(v, textures)}`);
    return `{${entries.join()}}`;
  }
  return identify(value);
}

const identities = new WeakMap<object, number>();
let identified = 0;

function identify(value: object): string {
  let id = identities.get(value);
  if (id === undefined) {
    id = ++identified;
    identities.set(value, id);
  }
  return `#${id}`;
}
