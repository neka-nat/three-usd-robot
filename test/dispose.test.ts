import type * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGhostRobot } from "../src/helpers.js";
import { type AssetResolver, ThreeUsdRobotLoader } from "../src/index.js";

// Freeing a robot (M39): three.js keeps geometries, materials, textures,
// instances and shadow maps on the GPU until each of them is told to go.

afterEach(() => vi.unstubAllGlobals());

/** A crane: a link with a painted housing and bolts, a lamp, and scenery. */
const CRANE = `#usda 1.0
(
    defaultPrim = "World"
    upAxis = "Y"
)
def Xform "World"
{
    def Xform "Crane" (prepend apiSchemas = ["PhysicsArticulationRootAPI"])
    {
        def Xform "base" (prepend apiSchemas = ["PhysicsRigidBodyAPI"])
        {
            def Mesh "housing" (prepend apiSchemas = ["MaterialBindingAPI"])
            {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                texCoord2f[] primvars:st = [(0, 0), (1, 0), (0, 1)] (interpolation = "vertex")
                rel material:binding = </World/Looks/Paint>
            }
            def PointInstancer "bolts"
            {
                rel prototypes = [</World/Crane/base/bolts/bolt>]
                int[] protoIndices = [0, 0]
                point3f[] positions = [(0, 0, 0), (1, 0, 0)]
                def Sphere "bolt" { double radius = 0.1 }
            }
            def SphereLight "lamp" (prepend apiSchemas = ["ShapingAPI"])
            {
                float inputs:shaping:cone:angle = 30
            }
        }
        def Xform "arm" (prepend apiSchemas = ["PhysicsRigidBodyAPI"])
        {
            def Cube "beam" { double size = 0.2 }
        }
        def PhysicsRevoluteJoint "turn"
        {
            rel physics:body0 = </World/Crane/base>
            rel physics:body1 = </World/Crane/arm>
            uniform token physics:axis = "Y"
        }
    }
    def Cube "crate" { double size = 0.5 }
    def Scope "Looks"
    {
        def Material "Paint"
        {
            token outputs:mdl:surface.connect = </World/Looks/Paint/Shader.outputs:out>
            def Shader "Shader"
            {
                uniform token info:implementationSource = "sourceAsset"
                uniform asset info:mdl:sourceAsset = @OmniPBR.mdl@
                uniform token info:mdl:sourceAsset:subIdentifier = "OmniPBR"
                asset inputs:diffuse_texture = @paint.png@
                asset inputs:normalmap_texture = @dents.png@
                asset inputs:detail_normalmap_texture = @peel.png@
            }
        }
    }
}
`;

const load = (options = {}) =>
  new ThreeUsdRobotLoader({ loadSceneGeometry: true, ...options }).parse(CRANE, "/crane.usda");

/** Counts the `dispose` events of everything below `root` that holds GPU memory. */
function watch(root: THREE.Object3D) {
  const freed = new Map<object, number>();
  const follow = (item: THREE.EventDispatcher<{ dispose: object }>) => {
    if (freed.has(item)) return;
    freed.set(item, 0);
    item.addEventListener("dispose", () => freed.set(item, freed.get(item)! + 1));
  };
  root.traverse((object) => {
    const { geometry, material, isInstancedMesh } = object as THREE.InstancedMesh;
    if (geometry) follow(geometry);
    if (isInstancedMesh) follow(object as never);
    for (const each of [material ?? []].flat()) {
      follow(each);
      const { texelMath } = each as { texelMath?: { detailNormal?: { texture: THREE.Texture } } };
      for (const value of [...Object.values(each), texelMath?.detailNormal?.texture]) {
        if ((value as THREE.Texture | null)?.isTexture) follow(value as THREE.Texture);
      }
    }
  });
  return freed;
}

describe("ThreeUsdRobot.dispose", () => {
  it("frees geometries, materials with all their textures, instances and shadow maps", async () => {
    const robot = await load();
    robot.showJointAxes = true; // lines, not meshes
    const freed = watch(robot);
    const kinds = [...freed.keys()] as Record<string, unknown>[];
    expect(kinds.filter((item) => item.isTexture)).toHaveLength(3);
    expect(kinds.filter((item) => item.isInstancedMesh)).toHaveLength(1);
    const lamp = robot.lights[0] as THREE.SpotLight;
    const shadow = vi.spyOn(lamp.shadow, "dispose");
    const left = vi.fn();
    robot.addEventListener("dispose", left);

    robot.dispose();
    expect([...freed.values()].filter((times) => times === 0)).toEqual([]);
    expect(shadow).toHaveBeenCalled();
    expect(left).toHaveBeenCalledTimes(1);
  });

  it("leaves a ghost's robot alone", async () => {
    const robot = await load();
    const ghost = createGhostRobot(robot);
    const [shown, previewed] = [watch(robot), watch(ghost)];
    ghost.dispose();
    expect(new Set(shown.values())).toEqual(new Set([0]));
    expect([...previewed].filter(([, times]) => times > 0)).toHaveLength(1); // its one material
  });

  it("stops asking for images that have not been fetched yet", async () => {
    vi.stubGlobal(
      "Image",
      class {
        onload = () => {};
        set src(_: string) {
          queueMicrotask(() => this.onload());
        }
      },
    );
    const panel = (i: number) => `
    def Mesh "Panel_${i}" (prepend apiSchemas = ["MaterialBindingAPI"])
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        texCoord2f[] primvars:st = [(0, 0), (1, 0), (0, 1)] (interpolation = "vertex")
        rel material:binding = </World/Look_${i}>
    }
    def Material "Look_${i}"
    {
        token outputs:mdl:surface.connect = </World/Look_${i}/Shader.outputs:out>
        def Shader "Shader"
        {
            uniform asset info:mdl:sourceAsset = @OmniPBR.mdl@
            asset inputs:diffuse_texture = @image_${i}.png@
        }
    }`;
    const panels = Array.from({ length: 20 }, (_, i) => panel(i)).join("");
    const fetched: string[] = [];
    let arrive = () => {};
    const network = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const assetResolver: AssetResolver = {
      resolve: (path) => path,
      fetchText: () => Promise.reject(new Error("no such module")),
      async fetchBytes(url) {
        fetched.push(url);
        await network;
        return new Uint8Array(4);
      },
    };
    const warnings: string[] = [];
    const robot = await new ThreeUsdRobotLoader({
      assetResolver,
      onWarn: (message) => warnings.push(message),
    }).parse(`#usda 1.0\ndef Xform "World"\n{${panels}\n}\n`, "/wall.usda");
    const images = () => fetched.filter((url) => url.endsWith(".png"));
    await vi.waitFor(() => expect(images().length).toBeGreaterThan(0));
    const underway = images().length;
    expect(underway).toBeLessThan(20);

    robot.dispose();
    arrive();
    await robot.texturesReady;
    expect(images()).toHaveLength(underway);
    expect(warnings.filter((message) => message.includes("could not be loaded"))).toEqual([]);
  });
});
