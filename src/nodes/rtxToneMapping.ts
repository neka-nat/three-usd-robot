/**
 * The `"RTX"` tone curve of `applyRenderDefaults` for `WebGPURenderer` (M40).
 */

import * as THREE from "three";
import type { Node, WebGPURenderer } from "three/webgpu";

/** Narkowicz's ACES fit per color channel — the same numbers as in `renderDefaults.ts`. */
function rtxToneMapping(color: Node, exposure: Node): Node {
  const c = (color as Node<"vec3">).mul(exposure as Node<"float">).mul(0.83);
  return c
    .mul(c.mul(2.51).add(0.03))
    .div(c.mul(c.mul(2.43).add(0.59)).add(0.14))
    .clamp();
}

/**
 * Teach a `WebGPURenderer` the `"RTX"` tone curve, as three's
 * `CustomToneMapping`. Call it once, before `applyRenderDefaults`:
 *
 * ```ts
 * registerRtxToneMapping(renderer);
 * applyRenderDefaults(renderer, { toneMapping: "RTX" });
 * ```
 */
export function registerRtxToneMapping(renderer: WebGPURenderer): void {
  const { library } = renderer;
  if (library.getToneMappingFunction(THREE.CustomToneMapping)) return;
  library.addToneMapping(rtxToneMapping, THREE.CustomToneMapping);
}
