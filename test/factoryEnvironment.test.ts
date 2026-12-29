// The factory hall as a computed environment map (M40).

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { createFactoryEnvironment } from "../src/rendering.js";

/** Mean radiance over the rows between two elevations (degrees), weighted by solid angle. */
function meanBetween(texture: THREE.DataTexture, from: number, to: number): number[] {
  const { width, height, data } = texture.image as { width: number; height: number } & {
    data: Uint16Array;
  };
  const sum = [0, 0, 0];
  let total = 0;
  for (let y = 0; y < height; y++) {
    const elevation = ((y + 0.5) / height - 0.5) * 180;
    if (elevation < from || elevation >= to) continue;
    const weight = Math.cos((elevation * Math.PI) / 180);
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        sum[c]! += weight * THREE.DataUtils.fromHalfFloat(data[(y * width + x) * 4 + c]!);
      }
      total += weight;
    }
  }
  return sum.map((v) => v / total);
}

describe("createFactoryEnvironment (M40)", () => {
  const texture = createFactoryEnvironment({ width: 256 });

  it("is an equirectangular HDR texture that any renderer takes", () => {
    expect(texture.image.width).toBe(256);
    expect(texture.image.height).toBe(128);
    expect(texture.mapping).toBe(THREE.EquirectangularReflectionMapping);
    expect(texture.type).toBe(THREE.HalfFloatType);
    expect(texture.colorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(texture.version).toBeGreaterThan(0);
  });

  it("lights from above: bright lamps overhead, dim walls and floor", () => {
    const [up, walls, floor] = [
      meanBetween(texture, 45, 90),
      meanBetween(texture, -10, 10),
      meanBetween(texture, -90, -45),
    ];
    expect(up[1]).toBeGreaterThan(5 * walls[1]!);
    expect(up[1]).toBeGreaterThan(5 * floor[1]!);
    expect(floor[1]).toBeGreaterThan(0);
    // Every texel is usable: finite and not negative.
    const { data } = texture.image as { data: Uint16Array };
    expect(data.every((v) => Number.isFinite(THREE.DataUtils.fromHalfFloat(v)))).toBe(true);
    expect(data.every((v) => THREE.DataUtils.fromHalfFloat(v) >= 0)).toBe(true);
  });

  it("can lie on its side for a Z-up scene", () => {
    /** The texel that a direction of the scene looks at, by three's equirect convention. */
    const look = (map: THREE.DataTexture, [x, y, z]: [number, number, number]) => {
      const { width, height, data } = map.image as { width: number; height: number } & {
        data: Uint16Array;
      };
      const column = Math.floor((Math.atan2(z, x) / (2 * Math.PI) + 0.5) * width) % width;
      const row = Math.min(Math.floor((Math.asin(y) / Math.PI + 0.5) * height), height - 1);
      return THREE.DataUtils.fromHalfFloat(data[(row * width + column) * 4 + 1]!);
    };
    const sideways = createFactoryEnvironment({ width: 512, up: "Z" });
    const upright = createFactoryEnvironment({ width: 512 });
    // The same view of the hall, given in Z-up and in Y-up coordinates.
    let [lit, dark] = [0, 0];
    for (let i = 0; i < 400; i++) {
      const [azimuth, elevation] = [i * 2.4, Math.asin(((i + 0.5) / 400) * 2 - 1)];
      const flat = Math.cos(elevation);
      const [a, b, c] = [flat * Math.cos(azimuth), flat * Math.sin(azimuth), Math.sin(elevation)];
      const here = look(sideways, [a, b, c]);
      const there = look(upright, [a, c, -b]);
      if (here > 5 && there > 5) lit++;
      if (here < 5 && there < 5) dark++;
    }
    expect(lit).toBeGreaterThan(10);
    expect(lit + dark).toBeGreaterThan(385); // texels on the edge of a lamp may differ
  });

  it("holds the same light at every size", () => {
    const large = meanBetween(createFactoryEnvironment({ width: 512 }), -90, 90);
    const small = meanBetween(createFactoryEnvironment({ width: 128 }), -90, 90);
    for (let c = 0; c < 3; c++) {
      expect(small[c]! / large[c]!).toBeGreaterThan(0.97);
      expect(small[c]! / large[c]!).toBeLessThan(1.03);
    }
  });
});
