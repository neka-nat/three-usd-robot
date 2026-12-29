/** `PointInstancer` → `THREE.InstancedMesh`, one per gprim of its prototypes (M42). */

import * as THREE from "three";
import {
  type Mat4,
  identity4,
  makeRotationFromQuat,
  makeScale,
  makeTranslation,
  multiply,
} from "../kinematics/transforms.js";
import { Quat, type Vec3 } from "../parser/ast.js";
import { isNonVisualPurpose, isPointInstancer, isRenderableGprim } from "../schemas/usdGeom.js";
import type { Prim } from "../usd/Prim.js";
import type { Stage } from "../usd/Stage.js";
import { computeLocalTransform } from "../usd/xformOps.js";

/**
 * Everything a `PointInstancer` draws, in the space of its prim. `build` makes
 * the object of one prototype gprim; its geometry and materials are shared by
 * all copies. Returns `null` when nothing is instanced.
 */
export function buildPointInstancerObject(
  instancer: Prim,
  stage: Stage,
  build: (gprim: Prim) => THREE.Object3D | null,
): THREE.Group | null {
  const group = new THREE.Group();
  for (const [gprim, placements] of placeGprims(instancer, stage)) {
    const object = build(gprim);
    if (!object) continue;
    if ((object as THREE.Mesh).isMesh) {
      group.add(...instancedMeshes(object as THREE.Mesh, placements));
      continue;
    }
    for (const placement of placements) group.add(placed(object.clone(), placement));
  }
  return group.children.length > 0 ? group : null;
}

/**
 * Three.js culls back faces by the sign of the whole mesh's transform, so
 * mirrored copies go in a mesh of their own that is itself mirrored.
 */
function instancedMeshes(mesh: THREE.Mesh, placements: Mat4[]): THREE.InstancedMesh[] {
  const matrix = new THREE.Matrix4();
  const isMirrored = (placement: Mat4) => matrix.fromArray(placement).determinant() < 0;
  const make = (matrices: Mat4[], own: Mat4) => {
    const copies = new THREE.InstancedMesh(mesh.geometry, mesh.material, matrices.length);
    for (const [i, m] of matrices.entries()) {
      copies.setMatrixAt(i, matrix.fromArray(multiply(own, m)));
    }
    copies.name = mesh.name;
    copies.castShadow = mesh.castShadow;
    copies.receiveShadow = mesh.receiveShadow;
    return placed(copies, own);
  };
  const upright = placements.filter((placement) => !isMirrored(placement));
  const mirrored = placements.filter(isMirrored);
  return [
    ...(upright.length > 0 ? [make(upright, identity4())] : []),
    ...(mirrored.length > 0 ? [make(mirrored, makeScale([-1, 1, 1]))] : []),
  ];
}

function placed<T extends THREE.Object3D>(object: T, matrix: Mat4): T {
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(matrix);
  object.matrixWorldNeedsUpdate = true;
  return object;
}

/** Where every gprim of the prototypes appears, in the space of the instancer. */
function placeGprims(
  instancer: Prim,
  stage: Stage,
  enclosing: readonly Prim[] = [],
): Map<Prim, Mat4[]> {
  const out = new Map<Prim, Mat4[]>();
  if (enclosing.includes(instancer)) return out; // instances itself: malformed
  const add = (gprim: Prim, placements: Mat4[]) => {
    out.set(gprim, [...(out.get(gprim) ?? []), ...placements]);
  };

  const instances = readInstances(instancer);
  for (const [index, path] of instancer.GetRelationship("prototypes").GetTargets().entries()) {
    const placements = instances.get(index);
    const root = stage.GetPrimAtPath(path);
    if (!placements || !root) continue;

    const visit = (prim: Prim, parent: Mat4) => {
      // The visibility and purpose of a prototype do not depend on where it is kept.
      if (prim.GetAttribute("visibility").Get() === "invisible" || isNonVisualPurpose(prim)) return;
      const local = multiply(parent, computeLocalTransform(prim).matrix);
      if (isPointInstancer(prim)) {
        for (const [gprim, inner] of placeGprims(prim, stage, [...enclosing, instancer])) {
          const own = inner.map((m) => multiply(local, m));
          add(
            gprim,
            placements.flatMap((p) => own.map((m) => multiply(p, m))),
          );
        }
        return;
      }
      if (isRenderableGprim(prim))
        add(
          prim,
          placements.map((p) => multiply(p, local)),
        );
      for (const child of prim.GetChildren()) visit(child, local);
    };
    visit(root, identity4());
  }
  return out;
}

/** The transforms of the shown instances, by the index of their prototype. */
function readInstances(instancer: Prim): Map<number, Mat4[]> {
  const read = <T>(name: string, isItem: (v: unknown) => v is T): T[] => {
    const value: unknown = instancer.GetAttribute(name).Get();
    return Array.isArray(value) && value.every(isItem) ? value : [];
  };
  const positions = read("positions", isVec3);
  const scales = read("scales", isVec3);
  const precise = read("orientationsf", isQuat);
  const orientations = precise.length > 0 ? precise : read("orientations", isQuat);
  const ids = read("ids", isNumber);
  const inactive: unknown = instancer.GetMetadata("inactiveIds");
  const hidden = new Set([
    ...read("invisibleIds", isNumber),
    ...(Array.isArray(inactive) ? inactive : []),
  ]);

  const out = new Map<number, Mat4[]>();
  for (const [i, prototype] of read("protoIndices", isNumber).entries()) {
    const position = positions[i];
    if (!position || hidden.has(ids[i] ?? i)) continue;
    let matrix = makeTranslation(position);
    if (orientations[i]) matrix = multiply(matrix, makeRotationFromQuat(orientations[i]));
    if (scales[i]) matrix = multiply(matrix, makeScale(scales[i]));
    const list = out.get(prototype);
    if (list) list.push(matrix);
    else out.set(prototype, [matrix]);
  }
  return out;
}

const isNumber = (v: unknown): v is number => typeof v === "number";
const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(isNumber);
const isQuat = (v: unknown): v is Quat => v instanceof Quat;
