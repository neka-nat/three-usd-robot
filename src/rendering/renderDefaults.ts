/**
 * One-call renderer defaults (M28) — the settings every USD viewer built on
 * this library ends up wanting: filmic tone mapping (USD lights and HDRI
 * domes are HDR values; three's default `NoToneMapping` clips them), soft
 * shadow maps (the loader pre-flags meshes and lights, M25), and optionally
 * an exposure — either a plain multiplier or a `UsdGeomCamera` description,
 * whose USD 24.11 linear exposure scale is applied (M27).
 *
 * Deliberately small: post-processing (AO, SSR, TAA, bloom) stays out of the
 * library — compose passes in your app; the Vite example shows a setup with
 * ambient occlusion.
 */

import * as THREE from "three";
import { type CameraDescription, computeCameraExposureScale } from "../schemas/usdGeomCamera.js";

/**
 * Filmic curve to install. `"RTX"` applies an ACES curve to each color channel
 * by itself, the way Omniverse RTX renders (M40): paint keeps its hue, where
 * three's `"ACES"` turns a bright green yellowish and an orange pale. It is as
 * bright as `"ACES"` at the same exposure. `"none"` restores three's linear
 * pass-through.
 */
export type ToneMappingPreset = "ACES" | "RTX" | "AgX" | "neutral" | "none";

export type RenderDefaultsOptions = {
  /**
   * Default `"ACES"`. `"neutral"` (Khronos PBR Neutral) needs three r162+.
   * `"RTX"` defines three's `CustomToneMapping` — call this before the first
   * frame. An `OutputPass` applies it from r173 on; a `WebGPURenderer` needs
   * `registerRtxToneMapping` from `three-usd-robot/nodes` first.
   */
  toneMapping?: ToneMappingPreset;
  /**
   * Sets `toneMappingExposure`: a number as-is, or a
   * {@link CameraDescription} via its linear exposure scale
   * ({@link computeCameraExposureScale}). Left untouched when omitted.
   */
  exposure?: number | CameraDescription;
  /** Enable soft shadow maps (default `true`; see {@link softShadowMapType}). */
  shadows?: boolean;
  /** Receives compatibility diagnostics. */
  onWarn?: (message: string) => void;
};

/**
 * The renderer surface this helper touches — satisfied by `WebGLRenderer`
 * and `WebGPURenderer` alike, without depending on `three/webgpu` types.
 */
export type RenderDefaultsTarget = {
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  shadowMap: { enabled: boolean; type: THREE.ShadowMapType };
  readonly isWebGPURenderer?: boolean;
  /** Where a `WebGPURenderer` keeps its tone curves. */
  readonly library?: { getToneMappingFunction(toneMapping: THREE.ToneMapping): unknown };
};

/**
 * Apply viewer defaults to a renderer:
 *
 * ```ts
 * import { applyRenderDefaults } from "three-usd-robot/rendering";
 *
 * applyRenderDefaults(renderer); // ACES + soft shadow maps
 * applyRenderDefaults(renderer, { toneMapping: "RTX" }); // the colors of Isaac Sim
 * applyRenderDefaults(renderer, { toneMapping: "AgX", exposure: robot.cameras[0]?.userData.usdCamera });
 * ```
 *
 * Only ever switches features on or assigns requested values — `shadows:
 * false` skips enabling shadow maps rather than force-disabling them.
 */
export function applyRenderDefaults(
  renderer: RenderDefaultsTarget,
  options: RenderDefaultsOptions = {},
): void {
  renderer.toneMapping = resolveToneMapping(renderer, options);
  if (options.exposure !== undefined) {
    renderer.toneMappingExposure =
      typeof options.exposure === "number"
        ? options.exposure
        : computeCameraExposureScale(options.exposure);
  }
  if (options.shadows ?? true) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = softShadowMapType();
  }
}

/**
 * The soft shadow-map type for the installed three (M29): `PCFShadowMap`
 * filters with a Vogel disk since r182, where `PCFSoftShadowMap` became
 * deprecated (and was removed from `WebGPURenderer` in r186); older releases
 * keep `PCFSoftShadowMap`. `revision` is overridable for tests.
 */
export function softShadowMapType(revision: number = Number(THREE.REVISION)): THREE.ShadowMapType {
  return revision >= 182 ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
}

/**
 * Narkowicz's fit of the ACES curve, per channel. The factor puts middle gray
 * where three's `ACESFilmicToneMapping` puts it.
 */
const RTX_TONE_MAPPING = /* glsl */ `vec3 CustomToneMapping( vec3 color ) {
	color *= 0.83 * toneMappingExposure;
	return saturate( ( color * ( 2.51 * color + 0.03 ) ) / ( color * ( 2.43 * color + 0.59 ) + 0.14 ) );
}`;

/** Fill in three's placeholder for `CustomToneMapping`; false when an app already did. */
function installRtxToneMapping(): boolean {
  const chunks = THREE.ShaderChunk as Record<string, string>;
  const chunk = chunks.tonemapping_pars_fragment ?? "";
  if (chunk.includes(RTX_TONE_MAPPING)) return true;
  const patched = chunk.replace(
    /vec3 CustomToneMapping\(\s*vec3 color\s*\)\s*\{\s*return color;\s*\}/,
    RTX_TONE_MAPPING,
  );
  chunks.tonemapping_pars_fragment = patched;
  return patched !== chunk;
}

function resolveToneMapping(
  renderer: RenderDefaultsTarget,
  { toneMapping = "ACES", onWarn }: RenderDefaultsOptions,
): THREE.ToneMapping {
  switch (toneMapping) {
    case "RTX":
      if (renderer.isWebGPURenderer) {
        if (renderer.library?.getToneMappingFunction(THREE.CustomToneMapping)) {
          return THREE.CustomToneMapping;
        }
        onWarn?.(
          'toneMapping "RTX" needs registerRtxToneMapping() from three-usd-robot/nodes on a WebGPURenderer; using "ACES" instead',
        );
        return THREE.ACESFilmicToneMapping;
      }
      if (installRtxToneMapping()) return THREE.CustomToneMapping;
      onWarn?.('the app defines its own CustomToneMapping; using "ACES" instead of "RTX"');
      return THREE.ACESFilmicToneMapping;
    case "none":
      return THREE.NoToneMapping;
    case "AgX":
      return THREE.AgXToneMapping;
    case "neutral": {
      // Runtime lookup: the peer floor (r160) predates NeutralToneMapping (r162).
      const neutral = (THREE as Record<string, unknown>).NeutralToneMapping;
      if (typeof neutral === "number") return neutral as THREE.ToneMapping;
      onWarn?.('this three.js has no NeutralToneMapping (added r162); using "ACES" instead');
      return THREE.ACESFilmicToneMapping;
    }
    case "ACES":
      return THREE.ACESFilmicToneMapping;
  }
}
