# Runtime guide

Everything around loading and driving a robot at runtime: input sources,
addressing, mimic joints, viewer helpers, static scenes, React, and using the
core without Three.js. For materials see [materials.md](./materials.md), for
animation and recorded playback see
[recorded-playback.md](./recorded-playback.md), for writing USD back out see
[export.md](./export.md).

## Input sources

`loadAsync(url)` fetches and composes multi-file assets. `parse` also takes
in-memory content: USDA source text, or an `ArrayBuffer` / typed array / `Blob`
holding any supported format — the zip / crate magic is sniffed, so a dropped
`File` or a response body works as-is:

```ts
const loader = new ThreeUsdRobotLoader();
await loader.parse(usdaText); // USDA source string
await loader.parse(file); // File / Blob from drag & drop or <input type="file">
await loader.parse(await res.arrayBuffer()); // a fetch you did yourself
```

`parseUsdz(data)` / `parseCrate(data, baseUrl)` stay as explicit-format entries,
and `parseRobotDescription(data)` returns the Three.js-independent IR. Pass a
`baseUrl` as the second `parse` argument if the layer has relative references
or texture paths to resolve.

## World up-axis & units

Stages load normalized: `metersPerUnit` scales the root, and the authored
`upAxis` (`"Y"` or `"Z"`) is rotated into your world convention via `worldUp`:

```ts
new ThreeUsdRobotLoader(); // default: "Y" — upright in a stock three.js scene
new ThreeUsdRobotLoader({ worldUp: "Z" }); // robotics-style Z-up world
new ThreeUsdRobotLoader({ worldUp: "keep" }); // leave the authored orientation

robot.worldUp; // which way is up in your world now ("Y" | "Z")
robot.upAxis; // authored stage value ("Y" | "Z"), independent of normalization
robot.metersPerUnit; // authored stage scale (already applied to the root)
```

Isaac Sim assets are Z-up, so the default makes them stand upright in a plain
three.js scene; a Z-up app (ROS-style) passes `worldUp: "Z"` once instead of
counter-rotating per asset. The older option `upAxisConversion` remains as a
deprecated alias (`"auto"` ≡ `worldUp: "Y"`, `"none"` ≡ `"keep"`).

## Stable addressing (naming contract)

Joints and links are keyed by their prim's **leaf name** while it is unique
across the robot; on a collision (say, two arms each with a `seg` link) the
colliding entries are keyed by their **full prim path** instead —
deterministically. Every accessor also takes the full prim path directly, so
tooling can pin exact prims no matter how the asset is named:

```ts
robot.setJointValue("/World/armL/j1", 0.4); // same joint as its key
robot.getLinkWorldMatrix("/World/armL/seg");
robot.getLinkObjectsByPath(); // Map<primPath, LinkObject>
robot.getJointObjectsByPath(); // Map<primPath, JointObject>
```

`LinkObject.primPath` / `JointObject.primPath` carry the reverse direction.

## Mimic joints (coupled DOFs)

Joints carrying a mimic constraint follow their leader automatically —
`follower = multiplier · leader + offset` — so a gripper closes from one
value. Both authoring forms are read: **`NewtonMimicAPI`** (what Isaac Sim 6 /
Newton and the official URDF importer write) and the legacy PhysX
`PhysxMimicJointAPI` (its `q + gearing·q_ref + offset = 0` convention is
sign-normalized). Followers are driven by their leader only: they drop out of
`getJointNames()`, and direct sets on them are ignored with a one-time warning.

```ts
robot.setJointValue("finger_joint", 0.02); // the mimicking finger mirrors it
robot.getMimicJointNames(); // ["right_finger_joint"]
robot.getJointObject("right_finger_joint")?.mimic; // { joint, multiplier, offset } (SI)
```

The PhysX form is keyed by dof on both ends — the `PhysxMimicJointAPI:<dof>`
instance names the dof of the *follower* being constrained, and
`referenceJointAxis` the leader's dof it reads. A revolute or prismatic joint
moves about exactly one dof, so a constraint naming any other one asks for a
degree of freedom the joint does not have: it is reported and the joints stay
independent, as the physics engines read it. (Isaac's Franka authors
`physxMimicJoint:rotX` on its prismatic finger, which is why that asset loads
with both fingers separately drivable.)

Chained mimics propagate; cycles and kind mismatches (angular vs linear) are
diagnosed by `validateRobotDescription` (`mimic-*` codes) and dropped with a
warning at extraction. `RobotBuilder.addRevolute/PrismaticJoint` take a
`mimic: { joint, multiplier?, offset? }` option, and export writes the
constraint back as `NewtonMimicAPI`.

## Viewer toggles & helpers

```ts
robot.showVisual = true;
robot.showCollision = false;
robot.showJointAxes = true; // built-in axes gizmos on each joint
robot.showLinkFrames = false;

import { addJointLimitHelpers } from "three-usd-robot/helpers";
addJointLimitHelpers(robot); // arc (revolute) / segment (prismatic) per joint
```

## Link highlighting & ghosts

Per-link appearance helpers cover the common viewer chores — flagging
colliding links, material swaps, and translucent "ghost" pose previews:

```ts
import {
  createGhostRobot,
  highlightLink,
  restoreLinkMaterials,
  setLinkMaterial,
} from "three-usd-robot/helpers";

highlightLink(robot, "link1"); // emissive red tint; maps/colors kept
highlightLink(robot, "/World/armL/seg", { color: 0xffaa00, opacity: 0.6 });
setLinkMaterial(robot, "link2", new THREE.MeshBasicMaterial({ wireframe: true }));
restoreLinkMaterials(robot, "link1"); // exact original materials back

const ghost = createGhostRobot(robot, { jointValues: { joint1: 1.2 } });
scene.add(ghost); // translucent copy previewing the target pose
ghost.setJointValues(ikSolution); // a full ThreeUsdRobot, driveable like the source
```

Highlights never stack (each call re-tints from the originals), and ghosts
share the source's geometry — cloning is cheap enough for onion-skinning.

## Picking & TCP target handle

The interaction pieces a viewer needs are input-agnostic, so a mouse raycast
and an XR controller ray share them. Every mesh the loader binds carries
`userData.primPath` / `userData.kind`, and links are `LinkObject`s, so a hit
resolves to its link by walking up the hierarchy:

```ts
import { pickLink, resolveLink, TcpTargetHandle } from "three-usd-robot/helpers";

const hit = resolveLink(robot, event.object); // R3F / pointer event → { link, primPath, kind } | null
const pick = pickLink([robotA, robotB], raycaster, { kinds: ["visual"] }); // nearest link along the ray
pick?.link.primPath; // works with every robot accessor
```

`pickLink` ignores meshes of other kinds and hidden ones (collision meshes
load hidden when `loadCollisions` is on, and would otherwise raycast), and is
blocked by the robots' static scenery (`occludeScenery`, default) and by any
`occluders` you pass — a link behind a wall is not picked. Static scenery
belongs to no link, so `resolveLink` returns `null` for it; a ghost's meshes
resolve against the ghost (`kind: "ghost"`).

`TcpTargetHandle` is the object a user drags to say "put the tool here". It
only turns that intent into `change` events carrying a `LinkPose` — the
application feeds the pose to its own IK and drives the robot, the same way
it would from any other UI — and while nobody holds it, it follows the live
tool link, so an unreachable target visibly snaps back on release:

```ts
const handle = new TcpTargetHandle(robot, "tool0", {
  constraints: { positionSnap: 0.005, angleSnap: Math.PI / 12 }, // robot-frame grid, 15°
  smoothing: 0.3, // damp hand jitter
});
scene.add(handle);
handle.addEventListener("change", ({ pose, phase }) => solveIk(pose)); // phase: "move" | "set"
handle.addEventListener("grabend", ({ pose }) => saveTeachPoint(pose));
handle.setStatus({ reachable: ik.converged }); // red gizmo when false, orange when colliding

transformControls.attach(handle); // mouse: the gizmo moves the handle itself …
transformControls.addEventListener("dragging-changed", (e) => (e.value ? handle.grab() : handle.release()));
handle.grab(controllerGrip); // … XR: the handle keeps its offset to the grip
```

Poses are reported in the scene world (`space: "world"`, default) or in the
robot's placement without its scale (`"robot"`: metres relative to the base).
Constraints — `lockPosition` / `lockRotation`, `translateAxes`, position and
angle snapping — are expressed in the robot frame and apply relative to the
pose at grab start. The handle updates itself on every render
(`autoUpdate`); call `update()` yourself at a chosen point of the frame
instead when that matters (an R3F `useFrame`). `setPose` places it
programmatically and clears `follow`.

## Static scene geometry

Loading a whole cell rather than a bare robot? Pass
`{ loadSceneGeometry: true }` to the loader to draw the static environment
(floor, guarding, racking, …) around the machines. A stage with **no
articulation at all** — a plain static USD scene — is detected and rendered as
scene geometry automatically, with the same unit / up-axis normalization; pass
`loadSceneGeometry: false` to opt out.

A `PointInstancer` — bolts, boxes on a shelf, the same part a thousand times —
becomes one `InstancedMesh` per gprim of its prototypes (M42), with
`orientations(f)`, `scales`, `invisibleIds` and `inactiveIds` applied. Its copies
are not prims, so picking one yields the path of the instancer.

As in USD, prims with `active = false` and `class` prims are not drawn. Concave
polygons, `leftHanded` meshes, and normals per face or per mesh come out right.

## Fewer draw calls

Each prim costs a draw call per camera and per shadow map, and a cell is made of
hundreds that share a handful of looks. `MergedMeshes` (M41) draws those together:
one set of meshes for the scenery, and one for each link, which goes on following
its joint.

```ts
import { MergedMeshes } from "three-usd-robot/helpers";

const merged = new MergedMeshes(robot);

merged.release(pallet); // draws itself again: move it, recolor it, …
merged.absorb(pallet); // back into the merged meshes, where it is now
merged.update(); // after moving or hiding prims in place
merged.dispose(); // everything draws itself again
```

| | Draw calls | Frame (WebGL, RTX 4090 Laptop) |
| --- | --- | --- |
| Demo cell | 2,288 → 378 | 7.2 → 4.8 ms |
| Isaac's `Simple_Warehouse` | 771 → 92 | 6.5 → 4.7 ms |

The prims keep their objects and are only skipped when drawing, so picking, tree
views and the USD export work as before. The
[highlight helpers](#link-highlighting--ghosts) know about it: a tinted link draws
itself until it is restored. Transparent and hidden meshes, collision shapes and
`InstancedMesh`es stay as they are. The copies take about as much memory as the
vertex data they stand for. Objects that move all the time by themselves belong
in `exclude`.

## Discarding a robot

Three.js keeps geometries, materials and textures on the GPU after an object has
left the scene, and the images of one SimReady asset can take a gigabyte. When a
robot is not needed any more, free them:

```ts
robot.removeFromParent();
robot.dispose(); // geometries, materials, textures, instances, shadow maps
```

Images that have not been requested yet are then left out. A ghost keeps the
geometry it shares with its robot. The environment that `applyUsdEnvironment`
installed belongs to the scene: dispose of the `texture` it returned.

## Lights (UsdLux)

`UsdLux` lights bind by default — independently of `loadSceneGeometry`, since
they light the robot — and land on `robot.lights` (DomeLights on
`robot.domeLights`), attached so link-mounted lights move with the joints.
Shadows come preconfigured, and intensity calibration is automatic
(`lightIntensityScale: "auto"` detects photometric Omniverse-style
authoring). A DomeLight becomes HDRI environment lighting
with one call — `applyUsdEnvironment(robot, scene)` from
`three-usd-robot/rendering`. Details, mappings and calibration guidance in
[Lighting](./lighting.md).

## Cameras (UsdGeomCamera)

`Camera` prims bind by default onto `robot.cameras` (`loadCameras: false` to
opt out), placed in the hierarchy so a wrist or sensor camera follows the
joints. USD and Three.js share the −Z-forward / +Y-up camera frame; film-back
metrics (`focalLength` / apertures, in mm) become the FOV and aspect,
clipping range and focus distance are normalized to world units like
everything else, and `projection = "orthographic"` maps to an
`OrthographicCamera` (apertures are tenths of a stage unit there). Fit a
bound camera to your canvas with
`conformCameraAspect(camera, width / height, policy?)` — the UsdRender
conform policies, `"expandAperture"` by default — and for authored-exposure
workflows feed `computeCameraExposureScale(camera.userData.usdCamera)` (the
USD 24.11 linear exposure formula; unauthored cameras yield `2^exposure`)
into `renderer.toneMappingExposure`. Depth of field is not simulated —
`fStop` / `focusDistance` are surfaced on `userData.usdCamera` (and
`camera.focus`) for your own bokeh pass.

## Joint slider panel (lil-gui)

```ts
import GUI from "lil-gui";
import { createJointSliderPanel } from "three-usd-robot/extras";

createJointSliderPanel(robot, new GUI()); // one slider per articulated joint
```

The panel takes the GUI instance from you, so the library never bundles
`lil-gui`.

## React Three Fiber

`three-usd-robot/react` provides a declarative `<UsdRobot>` (`react` and
`@react-three/fiber` are **optional** peer deps):

```tsx
import { Canvas } from "@react-three/fiber";
import { Suspense } from "react";
import { UsdRobot } from "three-usd-robot/react";

<Canvas camera={{ position: [2, 2, 2] }}>
  <Suspense fallback={null}>
    <UsdRobot
      url="/robot.usda"
      jointValues={{ joint1: 0.4 }} // controlled
      showJointAxes
      animate // play time-sampled trajectories
      onLoad={(robot) => console.log(robot.getJointNames())}
    />
  </Suspense>
  <ambientLight />
</Canvas>;
```

Also exported: `useUsdRobot(url)` (Suspense loader), `useRobotAnimation(robot)`,
`preloadUsdRobot`, `clearUsdRobotCache`. Pass a `ref` to `<UsdRobot>` for the
imperative API.

## Use it without Three.js

`three-usd-robot/core` is a standalone USD parser, writer and robot IR — handy
for server-side validation or asset tooling:

```ts
import { parseUsda, Stage, extractRobotDescription } from "three-usd-robot/core";

const desc = extractRobotDescription(Stage.OpenFromString(usdaText));
console.log(desc.rootLink, Object.keys(desc.joints));
```

Command line: `npx tsx scripts/usdc-to-usda.ts robot.usd` converts binary crate
and `.usdz` packages to ASCII USDA.
