/**
 * Loads texture image assets referenced by `UsdShade` materials.
 *
 * A {@link TextureProvider} maps an authored asset path (plus sampler/transform
 * options) to a `THREE.Texture`. The default provider fetches the image **bytes**
 * through the {@link AssetResolver} and decodes them via a blob — so it works
 * uniformly for textures served over HTTP and for images embedded inside a
 * `.usdz` package (whose resolver serves zip entries, not real URLs).
 *
 * Every call returns its own `THREE.Texture` (color space, wrap and transform
 * are free to change per mesh), but all textures of one URL share a single
 * image *source*, so a WebGL renderer uploads the image once (M39). Oversized
 * images are scaled down while decoding, and only a few load at a time —
 * official SimReady assets ship 4096² maps by the dozen.
 */

import * as THREE from "three";
import type { AssetResolver } from "../usd/AssetResolver.js";
import type { TextureTransform, TextureWrap } from "./MaterialBinding.js";
import { imageSize } from "./imageSize.js";

/**
 * Color space to interpret a texture in. Color/albedo and emissive maps are
 * `"srgb"`; data maps (normal, roughness, metalness, occlusion) are `"linear"`.
 */
export type TextureColorSpace = "srgb" | "linear";

/** Per-use sampler state applied to the returned `THREE.Texture`. */
export type TextureOptions = {
  /** Defaults to `"srgb"`. */
  colorSpace?: TextureColorSpace;
  wrapS?: TextureWrap;
  wrapT?: TextureWrap;
  transform?: TextureTransform;
  /** UV channel index (0 = `uv`, 1 = `uv1`, …) for multi-UV-set meshes. */
  channel?: number;
  /**
   * Where the asset path points, resolved from the layer or `.mdl` module that
   * authored it (M39). Absent on stages opened without composition — resolve
   * the asset path itself then.
   */
  resolvedPath?: string;
  /** Linear RGB to show when the image cannot be loaded (default white). */
  fallback?: readonly [number, number, number];
  /** The tiles (1001, 1002, …) of a `<UDIM>` path that the mesh's UVs lie on (M39). */
  udimTiles?: readonly number[];
};

/** Resolve an authored texture asset path to a `THREE.Texture` (or `null`). */
export type TextureProvider = (assetPath: string, options?: TextureOptions) => THREE.Texture | null;

export type TextureProviderOptions = {
  /**
   * Anisotropic filtering level set on every texture (M29). Three clamps it
   * to the device maximum at upload time, so the default of 16 simply asks
   * for the best available — floors and panels stop blurring at grazing
   * angles. `1` disables it.
   */
  anisotropy?: number;
  /**
   * Longest side an image keeps, in pixels (M39, default 2048). Larger images
   * are scaled down while decoding: a 4096² map costs 85 MB of GPU memory with
   * its mip chain, a 2048² one 21 MB. `0` keeps every image as authored.
   */
  maxSize?: number;
  /** Images fetched and decoded at the same time (default 8). */
  maxConcurrent?: number;
  /** Once aborted, images whose turn has not come yet are left out. */
  signal?: AbortSignal;
};

/** A {@link TextureProvider} that can tell when the images it was asked for have arrived. */
export type AssetTextureProvider = TextureProvider & {
  /** Resolves once every image requested so far has loaded or failed. */
  settled(): Promise<void>;
};

const DEG2RAD = Math.PI / 180;
const DEFAULT_ANISOTROPY = 16;
const DEFAULT_MAX_SIZE = 2048;
const DEFAULT_MAX_CONCURRENT = 8;
/** Largest side of a UDIM atlas; every WebGL 2 desktop and headset supports it. */
const MAX_ATLAS_SIZE = 8192;
const UDIM = /<UDIM>|%3CUDIM%3E/i;

/** One image and the textures that show it. */
type SharedImage = {
  source: THREE.Texture["source"];
  /** Tiles of a UDIM set that is still open to more; loading closes it. */
  openTiles: Set<number> | undefined;
  /** Runs `use` with the outcome: now if it is known, else when it arrives. */
  whenDone(use: (outcome: Outcome) => void): void;
  done: Promise<void>;
};
type Outcome = DecodedImage | "failed";
type DecodedImage = {
  image: TexImageSource;
  /** `ImageBitmap`s are flipped while decoding; WebGL ignores `flipY` for them. */
  flipY: boolean;
  /** Maps the mesh's UVs onto a UDIM atlas. */
  uvTransform?: THREE.Matrix3;
};

/**
 * A {@link TextureProvider} backed by the {@link AssetResolver}, resolving
 * paths that carry no {@link TextureOptions.resolvedPath} against `baseUrl`.
 * An image that cannot be loaded is reported once and replaced by the
 * requested fallback color; outside a browser textures stay blank.
 *
 * The tiles of a `<UDIM>` path named by {@link TextureOptions.udimTiles} are
 * packed into one image (M39). Callers that name none get the first tile, and
 * a warning.
 */
export function createTextureProvider(
  resolver: AssetResolver,
  baseUrl: string,
  onWarn?: (message: string) => void,
  providerOptions: TextureProviderOptions = {},
): AssetTextureProvider {
  const images = new Map<string, SharedImage>();
  const anisotropy = Math.max(1, providerOptions.anisotropy ?? DEFAULT_ANISOTROPY);
  const maxSize = providerOptions.maxSize ?? DEFAULT_MAX_SIZE;
  const schedule = limiter(Math.max(1, providerOptions.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
  let warnedUdim = false;

  const locate = (assetPath: string, resolvedPath?: string): string | undefined => {
    if (resolvedPath !== undefined) return resolvedPath;
    try {
      return resolver.resolve(assetPath, baseUrl);
    } catch {
      return undefined;
    }
  };

  /** Start loading an image, or the tiles of a UDIM set (`url` is then its first). */
  const load = (
    url: string,
    source: THREE.Texture["source"],
    udim?: { tiles: readonly number[]; tileUrl: (tile: number) => string },
  ): SharedImage => {
    let outcome: Outcome | undefined;
    const waiting: ((outcome: Outcome) => void)[] = [];
    const finish = (result: Outcome) => {
      outcome = result;
      if (typeof result === "object") {
        source.data = result.image;
        source.needsUpdate = true;
      }
      for (const use of waiting.splice(0)) use(result);
    };
    const shared: Omit<SharedImage, "done"> = {
      source,
      openTiles: udim && new Set(udim.tiles),
      whenDone(use) {
        if (outcome === undefined) waiting.push(use);
        else use(outcome);
      },
    };
    const decode = async (): Promise<DecodedImage | undefined> => {
      if (providerOptions.signal?.aborted) return undefined;
      if (!udim) return loadImage(resolver, url, maxSize);
      // Meshes bound in the same turn add their tiles before this continues.
      await Promise.resolve();
      const tiles = [...(shared.openTiles ?? [])];
      shared.openTiles = undefined;
      return loadUdimAtlas(resolver, udim.tileUrl, tiles, maxSize);
    };
    // Without an image decoder (Node) there is nothing to load, or to report.
    const done = canDecodeImages()
      ? schedule(decode).then(
          (image) => image && finish(image),
          (error: Error) => {
            onWarn?.(`texture ${url} could not be loaded (${error.message}); using a plain color`);
            finish("failed");
          },
        )
      : Promise.resolve();
    return Object.assign(shared, { done });
  };

  const udimOf = (assetPath: string, { resolvedPath, udimTiles }: TextureOptions) => {
    if (!UDIM.test(resolvedPath ?? assetPath)) return undefined;
    if (!udimTiles?.length && !warnedUdim) {
      warnedUdim = true;
      onWarn?.(`no tiles of the UDIM set ${assetPath} were asked for; using 1001 only`);
    }
    const tileUrl = (tile: number) => {
      const named = (path: string) => path.replace(UDIM, String(tile));
      return locate(named(assetPath), resolvedPath && named(resolvedPath)) ?? "";
    };
    return { tiles: udimTiles?.length ? udimTiles : [1001], tileUrl };
  };

  const provider: TextureProvider = (assetPath, options = {}) => {
    const udim = udimOf(assetPath, options);
    const url = udim ? udim.tileUrl(1001) : locate(assetPath, options.resolvedPath);
    if (!url) return null;

    const texture = new THREE.Texture();
    texture.colorSpace =
      options.colorSpace === "linear" ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    texture.wrapS = toThreeWrap(options.wrapS);
    texture.wrapT = toThreeWrap(options.wrapT);
    texture.anisotropy = anisotropy;
    if (options.channel !== undefined) texture.channel = options.channel;
    applyTransform(texture, options.transform);

    const key = udim ? `udim:${url}` : url;
    let shared = images.get(key);
    if (shared && (!udim || shared.openTiles)) {
      texture.source = shared.source;
      for (const tile of udim?.tiles ?? []) shared.openTiles?.add(tile);
    } else {
      shared = load(url, texture.source, udim);
      images.set(key, shared);
    }
    shared.whenDone((outcome) => {
      if (typeof outcome === "object") {
        texture.flipY = outcome.flipY;
        if (outcome.uvTransform) {
          if (texture.matrixAutoUpdate) texture.updateMatrix();
          texture.matrixAutoUpdate = false;
          texture.matrix.premultiply(outcome.uvTransform);
        }
        // Not `needsUpdate`: that would also mark the shared source dirty and
        // upload the image again for textures that already show it.
        (texture as { version: number }).version++;
      } else {
        texture.source = new THREE.Texture(solidPixel(options)).source;
        texture.needsUpdate = true;
      }
    });
    return texture;
  };
  const settled = async () => {
    await Promise.all([...images.values()].map((image) => image.done));
  };
  return Object.assign(provider, { settled });
}

/** Run at most `limit` tasks at a time, in request order. */
function limiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const queue: (() => void)[] = [];
  let active = 0;
  const next = () => {
    if (active < limit) queue.shift()?.();
  };
  return (task) =>
    new Promise((resolve, reject) => {
      queue.push(() => {
        active++;
        task()
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      });
      next();
    });
}

function canDecodeImages(): boolean {
  return typeof Image !== "undefined" || typeof createImageBitmap !== "undefined";
}

/** An image file as fetched. */
type Encoded = { bytes: Uint8Array; type: string; size: ReturnType<typeof imageSize> };

async function fetchImage(resolver: AssetResolver, url: string): Promise<Encoded> {
  const bytes = resolver.fetchBytes
    ? await resolver.fetchBytes(url)
    : new TextEncoder().encode(await resolver.fetchText(url));
  return { bytes, type: mimeOf(url), size: imageSize(bytes) };
}

/**
 * Fetch image bytes through the resolver and decode them, scaled to fit
 * `maxSize`. Images that fit decode into an `HTMLImageElement`, which keeps
 * only the compressed file in memory once the GPU has its copy.
 */
async function loadImage(
  resolver: AssetResolver,
  url: string,
  maxSize: number,
): Promise<DecodedImage> {
  const file = await fetchImage(resolver, url);
  const { size } = file;
  const longest = size ? Math.max(...size) : 0;
  if (size && maxSize > 0 && longest > maxSize) {
    const [width, height] = size.map((side) =>
      Math.max(1, Math.round((side * maxSize) / longest)),
    ) as [number, number];
    return (await decodeBitmap(file, [width, height])) ?? drawScaled(file, width, height);
  }
  try {
    return { image: await decodeElement(file), flipY: true };
  } catch (error) {
    // No Image element (a worker), or no memory left for blobs.
    const bitmap = await decodeBitmap(file);
    if (!bitmap) throw error;
    return bitmap;
  }
}

/** Pack UDIM tiles into one image, side by side as they lie in UV space. */
async function loadUdimAtlas(
  resolver: AssetResolver,
  tileUrl: (tile: number) => string,
  tiles: number[],
  maxSize: number,
): Promise<DecodedImage> {
  const cells = tiles.map((tile) => [(tile - 1001) % 10, Math.floor((tile - 1001) / 10)] as const);
  const [columns, rows] = [cells.map(([u]) => u), cells.map(([, v]) => v)];
  const [u0, v0] = [Math.min(...columns), Math.min(...rows)];
  const [width, height] = [Math.max(...columns) - u0 + 1, Math.max(...rows) - v0 + 1];
  const uvTransform = new THREE.Matrix3()
    .makeTranslation(-u0, -v0)
    .premultiply(new THREE.Matrix3().makeScale(1 / width, 1 / height));
  if (tiles.length === 1) {
    return { ...(await loadImage(resolver, tileUrl(tiles[0]!), maxSize)), uvTransform };
  }

  // A set may lack tiles; the rest still shows.
  const fetched = await Promise.allSettled(
    tiles.map((tile) => fetchImage(resolver, tileUrl(tile))),
  );
  const images = fetched.map((result) => (result.status === "fulfilled" ? result.value : null));
  if (images.every((image) => image === null)) throw (fetched[0] as PromiseRejectedResult).reason;
  const largest = Math.max(...images.map((image) => Math.max(...(image?.size ?? [1]))));
  const side = Math.min(
    largest,
    maxSize || largest,
    Math.floor(MAX_ATLAS_SIZE / Math.max(width, height)),
  );
  const canvas = document.createElement("canvas");
  canvas.width = width * side;
  canvas.height = height * side;
  const context = canvas.getContext("2d");
  for (const [i, tile] of images.entries()) {
    if (!tile) continue;
    const image = await decodeElement(tile);
    const [u, v] = cells[i]!;
    context?.drawImage(image, (u - u0) * side, (height - 1 - (v - v0)) * side, side, side);
  }
  return { image: canvas, flipY: true, uvTransform };
}

/** Decode off the main thread, scaling on the way; `undefined` where unsupported. */
async function decodeBitmap(
  file: Encoded,
  size?: [width: number, height: number],
): Promise<DecodedImage | undefined> {
  if (typeof createImageBitmap === "undefined") return undefined;
  const options: ImageBitmapOptions = {
    imageOrientation: "flipY",
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
    ...(size ? { resizeWidth: size[0], resizeHeight: size[1], resizeQuality: "high" } : {}),
  };
  for (const decode of [bitmapFromBytes, bitmapFromBlob]) {
    try {
      const image = await decode(file, options);
      // Older browsers ignore the options they don't know.
      if (!size || (image.width === size[0] && image.height === size[1])) {
        return { image, flipY: false };
      }
      image.close();
    } catch {
      // Try the next way; the element decoder reports undecodable images.
    }
  }
  return undefined;
}

/**
 * WebCodecs reads the bytes where they are. Every blob is copied into a store
 * that is emptied late: a warehouse of 4096² maps fills it, and the images
 * after that fail to decode.
 */
async function bitmapFromBytes(
  { bytes, type }: Encoded,
  options: ImageBitmapOptions,
): Promise<ImageBitmap> {
  const decoder = new ImageDecoder({
    data: bytes as BufferSource,
    type,
    colorSpaceConversion: "none",
  });
  try {
    const { image } = await decoder.decode();
    try {
      return await createImageBitmap(image, options);
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
}

function bitmapFromBlob(file: Encoded, options: ImageBitmapOptions): Promise<ImageBitmap> {
  return createImageBitmap(blobOf(file), options);
}

async function drawScaled(file: Encoded, width: number, height: number): Promise<DecodedImage> {
  const image = await decodeElement(file);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
  return { image: canvas, flipY: true };
}

function blobOf({ bytes, type }: Encoded): Blob {
  return new Blob([bytes as BlobPart], { type });
}

async function decodeElement(file: Encoded): Promise<HTMLImageElement> {
  if (typeof Image === "undefined") throw new Error(UNDECODABLE);
  const objectUrl = URL.createObjectURL(blobOf(file));
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(UNDECODABLE));
      img.src = objectUrl;
    });
  } finally {
    // The decoded image keeps its pixels; the blob URL can be released.
    URL.revokeObjectURL(objectUrl);
  }
}
const UNDECODABLE = "the image cannot be decoded";

/** A 1 × 1 image of the requested fallback color, in the texture's encoding. */
function solidPixel({ fallback = [1, 1, 1], colorSpace }: TextureOptions): ImageData {
  const color = new THREE.Color().setRGB(fallback[0], fallback[1], fallback[2]);
  if (colorSpace !== "linear") color.convertLinearToSRGB();
  const texel = [...color.toArray(), 1].map((v) => Math.min(Math.max(v, 0), 1) * 255);
  return new ImageData(new Uint8ClampedArray(texel), 1, 1);
}

function toThreeWrap(wrap: TextureWrap | undefined): THREE.Wrapping {
  switch (wrap) {
    case "clamp":
    case "black": // three has no border color; clamp is the closest mode
      return THREE.ClampToEdgeWrapping;
    case "mirror":
      return THREE.MirroredRepeatWrapping;
    default:
      return THREE.RepeatWrapping;
  }
}

/**
 * Put a {@link TextureTransform} on a texture. three composes offset / repeat /
 * rotation as MDL does: rotate clockwise, then scale. `UsdTransform2d` scales
 * first and rotates counter-clockwise, which those three fields can only
 * express while the scale is uniform; otherwise the matrix is set directly.
 */
function applyTransform(texture: THREE.Texture, t: TextureTransform | undefined): void {
  if (!t) return;
  const [sx, sy] = t.scale ?? [1, 1];
  const [tx, ty] = t.translation ?? [0, 0];
  const angle = (t.rotation ?? 0) * DEG2RAD;
  texture.repeat.set(sx, sy);
  texture.offset.set(tx, ty);
  texture.center.set(0, 0); // both conventions rotate about the origin
  texture.rotation = t.convention === "mdl" ? angle : -angle;
  if (t.convention !== "mdl" && angle !== 0 && sx !== sy) {
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    texture.matrixAutoUpdate = false;
    texture.matrix.set(c * sx, -s * sy, tx, s * sx, c * sy, ty, 0, 0, 1);
  }
}

function mimeOf(url: string): string {
  if (/\.jpe?g$/i.test(url)) return "image/jpeg";
  if (/\.webp$/i.test(url)) return "image/webp";
  return "image/png";
}
