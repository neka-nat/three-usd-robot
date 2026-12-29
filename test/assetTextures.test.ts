import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AssetResolver,
  Stage,
  type TextureOptions,
  ThreeUsdRobotLoader,
  composeLayer,
  createMemoryResolver,
  createTextureProvider,
  loadMdlModules,
} from "../src/index.js";
import { buildMeshMaterials } from "../src/three/MeshBinding.js";
import { imageSize } from "../src/three/imageSize.js";

// M39: textures of official assets — paths anchored to the layer (or .mdl
// module) that authors them, one GPU image per file, a size limit, plain colors
// for missing images, and UDIM sets.

afterEach(() => vi.unstubAllGlobals());

/** A PNG header with the given size; nothing decodes the rest in these tests. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x89504e47);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

type Drawn = { size: [number, number]; draws: number[][] };

/** Stand-ins for the browser's image decoders. */
function stubDecoders() {
  const log = { bitmaps: [] as ImageBitmapOptions[], active: 0, peak: 0, canvases: [] as Drawn[] };
  vi.stubGlobal(
    "Image",
    class {
      onload = () => {};
      set src(_: string) {
        log.active++;
        log.peak = Math.max(log.peak, log.active);
        setTimeout(() => {
          log.active--;
          this.onload();
        }, 1);
      }
    },
  );
  vi.stubGlobal("createImageBitmap", async (_: Blob, options: ImageBitmapOptions) => {
    log.bitmaps.push(options);
    return { width: options.resizeWidth, height: options.resizeHeight, close() {} };
  });
  vi.stubGlobal(
    "ImageData",
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  );
  vi.stubGlobal("document", {
    createElement() {
      const canvas = {
        width: 0,
        height: 0,
        draws: [] as number[][],
        getContext: () => ({
          drawImage: (_: unknown, ...at: number[]) => canvas.draws.push(at),
        }),
      };
      const drawn: Drawn = { size: [0, 0], draws: canvas.draws };
      log.canvases.push(drawn);
      Object.defineProperty(drawn, "size", { get: () => [canvas.width, canvas.height] });
      return canvas;
    },
  });
  return log;
}

function countingResolver(files: Record<string, Uint8Array>) {
  const fetched: string[] = [];
  const base = createMemoryResolver(files);
  const resolver: AssetResolver = {
    ...base,
    fetchBytes(url) {
      fetched.push(url);
      return base.fetchBytes!(url);
    },
  };
  return { resolver, fetched };
}

/** Every texture the meshes of a composed stage ask their provider for. */
async function texturesAsked(files: Record<string, string>, url: string) {
  const resolver = createMemoryResolver(files);
  const stage = Stage.OpenFromFile(await composeLayer(files[url]!, url, resolver));
  const mdl = await loadMdlModules(stage, resolver, url);
  const asked: [path: string, options: TextureOptions][] = [];
  for (const prim of stage.Traverse()) {
    if (prim.GetTypeName() !== "Mesh") continue;
    const provider = (path: string, options: TextureOptions = {}) => {
      asked.push([path, options]);
      return new THREE.Texture();
    };
    buildMeshMaterials(prim, stage, provider, undefined, mdl);
  }
  return asked;
}

const texel = (texture: THREE.Texture) => [...(texture.image as ImageData).data];

describe("texture provider (M39)", () => {
  it("uses a resolved path as it is, and resolves an authored one", async () => {
    stubDecoders();
    const { resolver, fetched } = countingResolver({});
    const provider = createTextureProvider(resolver, "/scene/main.usda");
    provider("./tex/a.png", { resolvedPath: "/parts/pump/tex/a.png" });
    provider("./tex/a.png");
    await provider.settled();
    expect(fetched).toEqual(["/parts/pump/tex/a.png", "/scene/tex/a.png"]);
  });

  it("shares one image between textures that keep their own settings", async () => {
    stubDecoders();
    const { resolver, fetched } = countingResolver({ "/a.png": png(64, 64) });
    const provider = createTextureProvider(resolver, "/main.usda");
    const color = provider("a.png", { transform: { scale: [2, 2] } })!;
    const data = provider("a.png", { colorSpace: "linear", wrapS: "clamp" })!;
    expect(color).not.toBe(data);
    expect(color.source).toBe(data.source);
    expect([color.colorSpace, data.colorSpace]).toEqual([THREE.SRGBColorSpace, THREE.NoColorSpace]);
    expect([color.wrapS, data.wrapS]).toEqual([THREE.RepeatWrapping, THREE.ClampToEdgeWrapping]);
    expect([color.repeat.x, data.repeat.x]).toEqual([2, 1]);
    await provider.settled();
    expect(fetched).toEqual(["/a.png"]);
    expect(color.image).toBeTruthy();

    // A texture made after the image arrived must not upload it again.
    const uploads = color.source.version;
    const late = provider("a.png")!;
    expect(late.source).toBe(color.source);
    expect(late.version).toBeGreaterThan(0);
    expect(color.source.version).toBe(uploads);
  });

  it("scales oversized images down while decoding", async () => {
    const log = stubDecoders();
    const files = { "/big.png": png(4096, 1024), "/fits.png": png(2048, 2048) };
    const provider = createTextureProvider(createMemoryResolver(files), "/main.usda");
    const [big, fits] = [provider("big.png")!, provider("fits.png")!];
    await provider.settled();
    expect(log.bitmaps).toHaveLength(1);
    expect(log.bitmaps[0]).toMatchObject({
      resizeWidth: 2048,
      resizeHeight: 512,
      imageOrientation: "flipY",
    });
    expect([big.flipY, fits.flipY]).toEqual([false, true]);

    const authored = createTextureProvider(createMemoryResolver(files), "/main.usda", undefined, {
      maxSize: 0,
    });
    authored("big.png");
    await authored.settled();
    expect(log.bitmaps).toHaveLength(1);
  });

  it("loads a limited number of images at a time", async () => {
    const log = stubDecoders();
    const names = Array.from({ length: 12 }, (_, i) => `${i}.png`);
    const files = Object.fromEntries(names.map((name) => [`/${name}`, png(8, 8)]));
    const provider = createTextureProvider(createMemoryResolver(files), "/main.usda", undefined, {
      maxConcurrent: 3,
    });
    for (const name of names) provider(name);
    await provider.settled();
    expect(log.peak).toBe(3);
  });

  it("shows the fallback color of an image that cannot be loaded, and says so once", async () => {
    stubDecoders();
    const warnings: string[] = [];
    const provider = createTextureProvider(createMemoryResolver({}), "/main.usda", (m) =>
      warnings.push(m),
    );
    const color = provider("gone.png", { fallback: [1, 0.2140411, 0] })!;
    const data = provider("gone.png", { fallback: [0.5, 0.5, 1], colorSpace: "linear" })!;
    await provider.settled();
    expect(texel(color)).toEqual([255, 128, 0, 255]);
    expect(texel(data)).toEqual([128, 128, 255, 255]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("/gone.png");
  });

  it("decodes without a blob where the browser can, and when it has no memory for one", async () => {
    const log = stubDecoders();
    const files = { "/big.png": png(4096, 4096), "/fits.png": png(64, 64) };
    vi.stubGlobal(
      "Image",
      class {
        onerror = () => {};
        set src(_: string) {
          queueMicrotask(() => this.onerror());
        }
      },
    );
    const frames: string[] = [];
    vi.stubGlobal(
      "ImageDecoder",
      class {
        constructor(readonly init: { type: string }) {}
        async decode() {
          frames.push(this.init.type);
          return { image: { close() {} } };
        }
        close() {}
      },
    );
    const provider = createTextureProvider(createMemoryResolver(files), "/main.usda", () => {
      throw new Error("unexpected warning");
    });
    const [big, fits] = [provider("big.png")!, provider("fits.png")!];
    await provider.settled();
    expect(frames).toEqual(["image/png", "image/png"]);
    expect(log.bitmaps).toHaveLength(2);
    expect([big.flipY, fits.flipY]).toEqual([false, false]);
  });

  it("stays silent and settles where no image can be decoded (Node)", async () => {
    const { resolver, fetched } = countingResolver({});
    const provider = createTextureProvider(resolver, "/main.usda", () => {
      throw new Error("unexpected warning");
    });
    expect(provider("a.png")).not.toBeNull();
    await provider.settled();
    expect(fetched).toEqual([]);
  });
});

describe("UDIM sets (M39)", () => {
  it("packs the tiles asked for in one turn into one image", async () => {
    const log = stubDecoders();
    const { resolver, fetched } = countingResolver({
      "/b.1001.png": png(1024, 1024),
      "/b.1003.png": png(1024, 1024),
      "/b.1011.png": png(512, 512),
    });
    const provider = createTextureProvider(resolver, "/main.usda");
    const a = provider("b.<UDIM>.png", { udimTiles: [1001, 1003] })!;
    const b = provider("b.<UDIM>.png", { udimTiles: [1011], transform: { scale: [1, 2] } })!;
    expect(a.source).toBe(b.source);
    await provider.settled();
    expect(fetched.sort()).toEqual(["/b.1001.png", "/b.1003.png", "/b.1011.png"]);
    expect(log.canvases).toHaveLength(1);
    expect(log.canvases[0]!.size).toEqual([3072, 2048]);
    // Row 0 of UV space lies at the bottom of the image.
    expect(log.canvases[0]!.draws).toEqual([
      [0, 1024, 1024, 1024],
      [2048, 1024, 1024, 1024],
      [0, 0, 1024, 1024],
    ]);
    const at = (texture: THREE.Texture, u: number, v: number) =>
      new THREE.Vector2(u, v).applyMatrix3(texture.matrix).toArray();
    expect(at(a, 2.5, 0.5)[0]).toBeCloseTo(2.5 / 3, 6);
    expect(at(a, 2.5, 0.5)[1]).toBeCloseTo(0.25, 6);
    expect(at(b, 0.5, 0.75)[1]).toBeCloseTo(0.75, 6); // the material's own scale comes first
  });

  it("shows a set that lacks a tile, and a single tile without packing", async () => {
    const log = stubDecoders();
    const files = { "/b.1002.png": png(256, 256) };
    const warnings: string[] = [];
    const provider = createTextureProvider(createMemoryResolver(files), "/main.usda", (m) =>
      warnings.push(m),
    );
    const partial = provider("b.<UDIM>.png", { udimTiles: [1001, 1002] })!;
    await provider.settled();
    expect(log.canvases[0]!.draws).toEqual([[256, 0, 256, 256]]);
    expect(partial.flipY).toBe(true);

    const single = provider("b.<UDIM>.png", { udimTiles: [1002] })!;
    await provider.settled();
    expect(log.canvases).toHaveLength(1);
    expect(new THREE.Vector2(1.25, 0.5).applyMatrix3(single.matrix).toArray()).toEqual([0.25, 0.5]);
    expect(warnings).toEqual([]);
  });

  it("asks for the tiles each painted face group lies on", async () => {
    const material = (name: string) => `
        def Material "${name}"
        {
            token outputs:surface.connect = </World/Looks/${name}/Surface.outputs:surface>
            def Shader "Surface"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor.connect = </World/Looks/${name}/Tex.outputs:rgb>
                token outputs:surface
            }
            def Shader "Tex"
            {
                uniform token info:id = "UsdUVTexture"
                asset inputs:file = @${name}.<UDIM>.png@
                color3f outputs:rgb
            }
        }`;
    const usda = `#usda 1.0
def Xform "World"
{
    def Scope "Looks"
    {${material("Body")}${material("Decal")}
    }
    def Mesh "geom"
    {
        int[] faceVertexCounts = [3, 3, 3]
        int[] faceVertexIndices = [0, 1, 2, 0, 2, 3, 0, 1, 3]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        texCoord2f[] primvars:st = [(0, 0), (1, 0), (1, 1), (1, 0), (2, 0), (2, 1), (3, 1), (4, 1), (4, 2)] (
            interpolation = "faceVarying"
        )
        def GeomSubset "body"
        {
            uniform token elementType = "face"
            uniform token familyName = "materialBind"
            int[] indices = [0, 1]
            rel material:binding = </World/Looks/Body>
        }
        def GeomSubset "decal"
        {
            uniform token elementType = "face"
            uniform token familyName = "materialBind"
            int[] indices = [2]
            rel material:binding = </World/Looks/Decal>
        }
    }
}`;
    const asked = await texturesAsked({ "/main.usda": usda }, "/main.usda");
    expect(asked.map(([path, options]) => [path, options.udimTiles])).toEqual([
      ["Body.<UDIM>.png", [1001, 1002]],
      ["Decal.<UDIM>.png", [1014]],
    ]);
  });
});

describe("asset paths of referenced layers (M39)", () => {
  const part = `#usda 1.0
(
    defaultPrim = "Part"
)
def Xform "Part" (
    variants = {
        string look = "painted"
    }
    prepend variantSets = "look"
)
{
    def Mesh "geom"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        rel material:binding = </Part/Mat>
    }
    variantSet "look" = {
        "painted" {
            def Material "Mat"
            {
                token outputs:mdl:surface.connect = </Part/Mat/Shader.outputs:out>
                def Shader "Shader"
                {
                    uniform asset info:mdl:sourceAsset = @./materials/Paint.mdl@
                    uniform token info:mdl:sourceAsset:subIdentifier = "Paint"
                    asset inputs:normalmap_texture = @./textures/n.png@
                    token outputs:out
                }
            }
        }
    }
}`;
  const paint = `mdl 1.4;
import ::OmniPBR::OmniPBR;
export material Paint(*) = OmniPBR(diffuse_texture: texture_2d("./maps/c.png", ::tex::gamma_srgb));`;

  it("anchors textures to the layer and the module that name them", async () => {
    const main = `#usda 1.0
def Xform "World"
{
    def "pump" (
        references = @../lib/pump/part.usda@
    )
    {
    }
}`;
    const asked = await texturesAsked(
      {
        "/scene/main.usda": main,
        "/lib/pump/part.usda": part,
        "/lib/pump/materials/Paint.mdl": paint,
      },
      "/scene/main.usda",
    );
    expect(asked.map(([path, options]) => [path, options.resolvedPath]).sort()).toEqual([
      ["./textures/n.png", "/lib/pump/textures/n.png"],
      ["materials/maps/c.png", "/lib/pump/materials/maps/c.png"],
    ]);
  });

  it("anchors a dome light's image, too", async () => {
    const dome = `#usda 1.0
(
    defaultPrim = "Sky"
)
def DomeLight "Sky"
{
    asset inputs:texture:file = @./sky.hdr@
}`;
    const robot = await new ThreeUsdRobotLoader({
      assetResolver: createMemoryResolver({ "/lib/sky/sky.usda": dome }),
    }).parse(
      `#usda 1.0
def Xform "World"
{
    def "Sky" (
        references = @../lib/sky/sky.usda@
    )
    {
    }
}`,
      "/scene/main.usda",
    );
    expect(robot.domeLights[0]).toMatchObject({
      textureFile: "./sky.hdr",
      resolvedTextureFile: "/lib/sky/sky.hdr",
    });
  });
});

describe("imageSize", () => {
  it("reads PNG, JPEG and WebP headers", () => {
    expect(imageSize(png(640, 480))).toEqual([640, 480]);
    const jpeg = new Uint8Array(40);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0, 6, 0, 0, 0, 0]); // an APP0 segment to skip
    jpeg.set([0xff, 0xc0, 0, 17, 8, 0x01, 0xe0, 0x02, 0x80], 10);
    expect(imageSize(jpeg)).toEqual([640, 480]);
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"));
    webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
    webp.set([0x7f, 0x02, 0, 0xdf, 0x01, 0], 24);
    expect(imageSize(webp)).toEqual([640, 480]);
    expect(imageSize(new Uint8Array(64))).toBeUndefined();
  });
});
