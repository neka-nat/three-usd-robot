/** Tiling textures for the fine structure of common surfaces (M43). */

import * as THREE from "three";
import type { SurfaceKind } from "../three/surfaceKind.js";

/** Noise with bumps of about `size` meters; `length` stretches them into streaks along u. */
type Grain = { size: number; length?: number };

type Recipe = {
  /** Bumps: each layer tilts the surface by `slope` on average, as a tangent. */
  relief: { tile: number; layers: (Grain & { slope: number })[] };
  /** Smudges and wear: the roughness goes up and down by the share `amount`. */
  roughness: { tile: number; amount: number; layers: (Grain & { weight: number })[] };
  /** The same for the color. */
  color?: { tile: number; amount: number; layers: (Grain & { weight: number })[] };
};

const RECIPES: Record<SurfaceKind, Recipe> = {
  // Orange peel on slightly wavy sheet metal.
  paint: {
    relief: {
      tile: 0.3,
      layers: [
        { size: 0.0012, slope: 0.018 },
        { size: 0.02, slope: 0.004 },
      ],
    },
    roughness: {
      tile: 1.7,
      amount: 0.22,
      layers: [
        { size: 0.1, weight: 1 },
        { size: 0.02, weight: 0.5 },
      ],
    },
  },
  // Ground or brushed along u: level on upright faces of a Z-up part.
  metal: {
    relief: { tile: 0.3, layers: [{ size: 0.0004, length: 0.03, slope: 0.05 }] },
    roughness: {
      tile: 0.9,
      amount: 0.3,
      layers: [
        { size: 0.0015, length: 0.15, weight: 0.7 },
        { size: 0.06, weight: 0.7 },
      ],
    },
  },
  // The eroded texture of a mold.
  plastic: {
    relief: { tile: 0.2, layers: [{ size: 0.0004, slope: 0.045 }] },
    roughness: { tile: 1.3, amount: 0.12, layers: [{ size: 0.08, weight: 1 }] },
  },
  rubber: {
    relief: { tile: 0.3, layers: [{ size: 0.0007, slope: 0.08 }] },
    roughness: {
      tile: 1.1,
      amount: 0.15,
      layers: [
        { size: 0.05, weight: 1 },
        { size: 0.008, weight: 0.6 },
      ],
    },
  },
  // A trowelled floor.
  concrete: {
    relief: {
      tile: 0.6,
      layers: [
        { size: 0.0012, slope: 0.05 },
        { size: 0.03, slope: 0.006 },
      ],
    },
    roughness: {
      tile: 2.6,
      amount: 0.3,
      layers: [
        { size: 0.25, weight: 1 },
        { size: 0.05, weight: 0.6 },
        { size: 0.01, weight: 0.4 },
      ],
    },
    color: {
      tile: 3.4,
      amount: 0.12,
      layers: [
        { size: 0.3, weight: 1 },
        { size: 0.06, weight: 0.7 },
        { size: 0.013, weight: 0.5 },
      ],
    },
  },
};

export type FinishTextures = {
  normalMap: THREE.Texture;
  /** What a full-scale texel of `normalMap` stands for, as a tangent. */
  slope: number;
  roughnessMap: THREE.Texture;
  /** Multiplies the roughness so that the map leaves it as it is on average. */
  roughness: number;
  map?: THREE.Texture;
  color: number;
};

const RELIEF_SIZE = 512;
const SHADE_SIZE = 256;

/** The textures of a kind of surface, for texture coordinates in meters. */
export function createFinishTextures(kind: SurfaceKind): FinishTextures {
  const { relief, roughness, color } = RECIPES[kind];
  const random = randomNumbers(kind.length * 7919 + kind.charCodeAt(0));
  const [normalMap, slope] = reliefTexture(relief, random);
  const textures: FinishTextures = {
    normalMap,
    slope,
    roughnessMap: shadeTexture(roughness, random),
    roughness: 1 + roughness.amount,
    color: 1,
  };
  if (color) {
    textures.map = shadeTexture(color, random, THREE.SRGBColorSpace);
    textures.color = 1 + color.amount;
  }
  return textures;
}

/** A normal map. It uses the whole range of its bytes: the slopes themselves are tiny. */
function reliefTexture(
  { tile, layers }: Recipe["relief"],
  random: () => number,
): [texture: THREE.Texture, slope: number] {
  const size = RELIEF_SIZE;
  const slopes = [new Float32Array(size * size), new Float32Array(size * size)] as const;
  for (const layer of layers) {
    const height = grain(size, layer, tile, random);
    const du = new Float32Array(size * size);
    const dv = new Float32Array(size * size);
    let sum = 0;
    for (let y = 0; y < size; y++) {
      const above = ((y + 1) % size) * size;
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        du[i] = (height[y * size + ((x + 1) % size)] as number) - (height[i] as number);
        dv[i] = (height[above + x] as number) - (height[i] as number);
        sum += (du[i] as number) ** 2 + (dv[i] as number) ** 2;
      }
    }
    const scale = layer.slope / Math.sqrt(sum / (size * size));
    for (let i = 0; i < size * size; i++) {
      slopes[0][i] = (slopes[0][i] as number) + scale * (du[i] as number);
      slopes[1][i] = (slopes[1][i] as number) + scale * (dv[i] as number);
    }
  }
  const limit = 3 * Math.hypot(...layers.map((layer) => layer.slope));
  const texels = new Uint8Array(size * size * 4).fill(255);
  for (let i = 0; i < size * size; i++) {
    for (const [k, slope] of slopes.entries()) {
      const share = THREE.MathUtils.clamp(-(slope[i] as number) / limit, -1, 1);
      texels[i * 4 + k] = Math.round((share * 0.5 + 0.5) * 255);
    }
  }
  return [tiling(texels, size, tile), limit];
}

/** A gray map from `(1 − amount) / (1 + amount)` to 1. */
function shadeTexture(
  { tile, amount, layers }: Recipe["roughness"],
  random: () => number,
  colorSpace: THREE.ColorSpace = THREE.NoColorSpace,
): THREE.Texture {
  const size = SHADE_SIZE;
  const sum = new Float32Array(size * size);
  for (const layer of layers) {
    const noise = grain(size, layer, tile, random);
    for (let i = 0; i < sum.length; i++)
      sum[i] = (sum[i] as number) + layer.weight * (noise[i] as number);
  }
  const limit = 2.5 * Math.hypot(...layers.map((layer) => layer.weight));
  const texels = new Uint8Array(size * size * 4).fill(255);
  const color = new THREE.Color();
  for (let i = 0; i < sum.length; i++) {
    const share = THREE.MathUtils.clamp((sum[i] as number) / limit, -1, 1);
    let value = (1 + amount * share) / (1 + amount);
    if (colorSpace === THREE.SRGBColorSpace) {
      value = color.setRGB(value, value, value).convertLinearToSRGB().r;
    }
    texels.fill(Math.round(value * 255), i * 4, i * 4 + 3);
  }
  const texture = tiling(texels, size, tile);
  texture.colorSpace = colorSpace;
  return texture;
}

function tiling(texels: Uint8Array, size: number, tile: number): THREE.Texture {
  const texture = new THREE.DataTexture(texels, size, size);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / tile, 1 / tile);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
  return texture;
}

/** White noise smoothed to bumps of the given size. Repeats at the borders; mean 0, RMS 1. */
function grain(size: number, bumps: Grain, tile: number, random: () => number): Float32Array {
  const values = new Float32Array(size * size);
  for (let i = 0; i < values.length; i++) values[i] = random() - 0.5;
  const texel = tile / size;
  // Three box filters in a row come close to a Gaussian.
  const reach = (sigma: number) => Math.round((Math.sqrt(4 * (sigma / texel) ** 2 + 1) - 1) / 2);
  for (let pass = 0; pass < 3; pass++) {
    smooth(values, size, 1, reach(bumps.length ?? bumps.size));
    smooth(values, size, size, reach(bumps.size));
  }
  let mean = 0;
  for (const value of values) mean += value / values.length;
  let variance = 0;
  for (const value of values) variance += (value - mean) ** 2 / values.length;
  const scale = 1 / Math.sqrt(variance || 1);
  for (let i = 0; i < values.length; i++) values[i] = ((values[i] as number) - mean) * scale;
  return values;
}

/** Average each value with the `reach` ones before and after it: along rows (step 1) or columns. */
function smooth(values: Float32Array, size: number, step: number, reach: number): void {
  if (reach < 1) return;
  const width = Math.min(reach, (size >> 1) - 1);
  const share = 1 / (2 * width + 1);
  // One line, with its end repeated before it and its start after it.
  const line = new Float32Array(size + 2 * width + 1);
  for (let k = 0; k < size; k++) {
    const start = step === 1 ? k * size : k;
    for (let i = 0; i < size; i++) line[width + i] = values[start + i * step] as number;
    line.copyWithin(0, size, size + width);
    line.copyWithin(size + width, width, 2 * width + 1);
    let sum = 0;
    for (let i = 0; i <= 2 * width; i++) sum += line[i] as number;
    for (let i = 0; i < size; i++) {
      values[start + i * step] = sum * share;
      sum += (line[i + 2 * width + 1] as number) - (line[i] as number);
    }
  }
}

/** The same numbers every time (mulberry32), so pictures can be compared. */
function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
