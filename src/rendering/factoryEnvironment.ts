/**
 * A factory hall as an environment map (M40).
 *
 * Robot assets rarely bring lights, and an evenly bright studio box — three's
 * `RoomEnvironment` — lights a white robot from every side, which flattens it.
 * A hall is lit the way robots are usually seen: rows of lamps overhead, dim
 * walls, a window to one side. Shoulders catch the light, undersides fall
 * off, and metal has lines and edges to reflect.
 *
 * The image is computed, not rendered: no renderer, no GPU and no download, so
 * the same texture serves `WebGLRenderer`, `WebGPURenderer` and path tracers.
 * Its levels were fitted to the lightness of official RTX thumbnails of three
 * robots without textures (FANUC CRX-10iA, UR10e, KUKA KR210), together with a
 * key light of {@link FACTORY_KEY_INTENSITY}.
 */

import * as THREE from "three";

export type FactoryEnvironmentOptions = {
  /** Image width in pixels; the height is half of it (default 1024). */
  width?: number;
  /** The scene axis that the ceiling lies along (default `"Y"`). */
  up?: "Y" | "Z";
};

/** The `DirectionalLight` intensity the environment was balanced with; it adds the shadow. */
export const FACTORY_KEY_INTENSITY = 1.8;

type Rgb = readonly [r: number, g: number, b: number];
type Vec3 = [x: number, y: number, z: number];
type Box = { min: Vec3; max: Vec3; color: Rgb };

/** The hall in meters, seen from `EYE` above the middle of the floor. */
const HALF_WIDTH = 12;
const HEIGHT = 8;
const EYE = 1.2;
/** Turns the lamp rows off the world axes, so that box-shaped parts show them. */
const TURN = 0.6;

/** Rows of LED strips running along z. */
const LAMP = {
  rows: [-7.2, -3.6, 0, 3.6, 7.2],
  halfWidth: 0.175,
  halfLength: 8,
  radiance: 30,
  color: [1, 0.975, 0.935] as Rgb,
};
/** Daylight openings: a wall axis and side, the extent along the wall, and heights. */
const WINDOWS = [
  { axis: 0, side: -1, from: -4.5, to: 4.5, bottom: 3, top: 6.2, light: [3.0, 3.6, 4.3] as Rgb },
  { axis: 2, side: 1, from: 0, to: 6, bottom: 2.3, top: 4.5, light: [1.9, 2.2, 2.5] as Rgb },
];
const FLOOR: Rgb = [0.063, 0.065, 0.066];
const WALL: Rgb = [0.075, 0.081, 0.087];
const CEILING: Rgb = [0.055, 0.058, 0.062];
/** Light that arrives after a bounce, taken as even across the hall. */
const BOUNCED = 0.9;
/** Machines and racks around the hall: something for the horizon to show. */
const MACHINES: Box[] = [0, 1, 2, 3, 4, 5, 6].map((i) => {
  const angle = i * 0.9 + 0.4;
  const [x, z] = [Math.cos(angle) * 8.5, Math.sin(angle) * 8.5];
  const color = (
    [
      [0.024, 0.069, 0.194],
      [0.43, 0.2, 0.01],
      [0.033, 0.038, 0.043],
    ] as Rgb[]
  )[i % 3]!;
  return { min: [x - 0.6, 0, z - 0.4], max: [x + 0.6, 2.4 + (i % 3), z + 0.4], color };
});

/**
 * Compute the hall as an equirectangular HDR texture for `scene.environment`,
 * at an `environmentIntensity` of 1 and an exposure of 1:
 *
 * ```ts
 * scene.environment = createFactoryEnvironment(); // { up: "Z" } for a Z-up scene
 * ```
 *
 * Build it once and share it; it takes some tens of milliseconds.
 */
export function createFactoryEnvironment(
  options: FactoryEnvironmentOptions = {},
): THREE.DataTexture {
  const width = Math.max(64, Math.round(options.width ?? 1024));
  const height = Math.round(width / 2);
  const data = new Uint16Array(width * height * 4);
  const one = THREE.DataUtils.toHalfFloat(1);
  const pixel = Math.PI / height;
  const [turnX, turnZ] = [Math.cos(TURN), Math.sin(TURN)];
  for (let row = 0; row < height; row++) {
    const elevation = ((row + 0.5) / height - 0.5) * Math.PI; // row 0 looks along -Y
    for (let column = 0; column < width; column++) {
      const azimuth = ((column + 0.5) / width - 0.5) * 2 * Math.PI;
      // The scene direction of the pixel, turned upright, then into the hall.
      const x = Math.cos(elevation) * Math.cos(azimuth);
      let y = Math.sin(elevation);
      let z = Math.cos(elevation) * Math.sin(azimuth);
      if (options.up === "Z") [y, z] = [z, -y];
      const color = radiance([x * turnX - z * turnZ, y, x * turnZ + z * turnX], pixel);
      const i = (row * width + column) * 4;
      for (let c = 0; c < 3; c++) data[i + c] = THREE.DataUtils.toHalfFloat(color[c]!);
      data[i + 3] = one;
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.name = "factoryEnvironment";
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/** What the eye sees along `d`; `pixel` is the angle a pixel spans. */
function radiance(d: Vec3, pixel: number): Rgb {
  const machine = d[1] < 0.5 ? hitMachine(d) : undefined;
  if (machine) return machine;

  // Inside a box: the nearest of the three planes that `d` runs towards.
  const toSide = HALF_WIDTH / Math.max(Math.abs(d[0]), Math.abs(d[2]), 1e-9);
  const toLevel = (d[1] > 0 ? HEIGHT - EYE : EYE) / Math.max(Math.abs(d[1]), 1e-9);
  const t = Math.min(toSide, toLevel);
  const point: Vec3 = [d[0] * t, EYE + d[1] * t, d[2] * t];

  if (toLevel < toSide) {
    if (d[1] < 0) return lit(FLOOR, point, [0, 1, 0]);
    const spot = (t * pixel) / d[1];
    const along = coverage(point[2], spot, -LAMP.halfLength, LAMP.halfLength);
    let across = 0;
    for (const row of LAMP.rows) {
      across += coverage(point[0], spot, row - LAMP.halfWidth, row + LAMP.halfWidth);
    }
    return mix(CEILING, scale(LAMP.color, LAMP.radiance), along * Math.min(across, 1));
  }

  const axis = Math.abs(d[0]) > Math.abs(d[2]) ? 0 : 2;
  const side = Math.sign(d[axis]);
  const normal: Vec3 = axis === 0 ? [-side, 0, 0] : [0, 0, -side];
  let color = lit(WALL, point, normal);
  for (const window of WINDOWS) {
    if (window.axis !== axis || window.side !== side) continue;
    const spot = t * pixel;
    const open =
      coverage(point[2 - axis]!, spot, window.from, window.to) *
      coverage(point[1], spot, window.bottom, window.top);
    color = mix(color, window.light, open);
  }
  return color;
}

/** How much of a span of `size` around `at` lies between `from` and `to`. */
function coverage(at: number, size: number, from: number, to: number): number {
  const overlap = Math.min(at + size / 2, to) - Math.max(at - size / 2, from);
  return Math.min(Math.max(overlap / size, 0), 1);
}

/** Diffuse surface light: the lamps, each row taken as four short pieces, plus the bounce. */
function lit(color: Rgb, point: Vec3, normal: Vec3): Rgb {
  const piece = LAMP.halfLength / 2;
  const y = HEIGHT - point[1];
  let sum = 0;
  for (const row of LAMP.rows) {
    const x = row - point[0];
    for (let i = 0; i < 4; i++) {
      const z = (i - 1.5) * piece - point[2];
      const facing = x * normal[0] + y * normal[1] + z * normal[2];
      if (facing > 0) sum += (facing * y) / (x * x + y * y + z * z) ** 2;
    }
  }
  const direct = sum * LAMP.radiance * 2 * LAMP.halfWidth * piece;
  return [
    (color[0] * (direct * LAMP.color[0] + BOUNCED)) / Math.PI,
    (color[1] * (direct * LAMP.color[1] + BOUNCED)) / Math.PI,
    (color[2] * (direct * LAMP.color[2] + BOUNCED)) / Math.PI,
  ];
}

function hitMachine(d: Vec3): Rgb | undefined {
  let nearest = Number.POSITIVE_INFINITY;
  let hit: Rgb | undefined;
  for (const { min, max, color } of MACHINES) {
    let [enter, leave, axis] = [0, nearest, -1];
    for (let a = 0; a < 3; a++) {
      const origin = a === 1 ? EYE : 0;
      const step = Math.abs(d[a]!) < 1e-9 ? 1e-9 : d[a]!;
      const [t0, t1] = [(min[a]! - origin) / step, (max[a]! - origin) / step];
      if (Math.min(t0, t1) > enter) [enter, axis] = [Math.min(t0, t1), a];
      leave = Math.min(leave, Math.max(t0, t1));
    }
    if (axis < 0 || enter >= leave) continue;
    nearest = enter;
    const normal: Vec3 = [0, 0, 0];
    normal[axis] = -Math.sign(d[axis]!);
    hit = lit(color, [d[0] * enter, EYE + d[1] * enter, d[2] * enter], normal);
  }
  return hit;
}

function scale(color: Rgb, k: number): Rgb {
  return [color[0] * k, color[1] * k, color[2] * k];
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
