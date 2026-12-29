/**
 * `three-usd-robot/rendering`
 *
 * Optional viewer-side rendering helpers, split from the main entry because
 * they import three's addons (`three/addons/…` loaders) — the same isolation
 * pattern as `three-usd-robot/nodes` for WebGPU/TSL (M22).
 *
 * ```ts
 * import { ThreeUsdRobotLoader } from "three-usd-robot";
 * import { applyRenderDefaults, applyUsdEnvironment } from "three-usd-robot/rendering";
 *
 * applyRenderDefaults(renderer, { toneMapping: "RTX" }); // Isaac Sim's colors + soft shadow maps
 * const robot = await new ThreeUsdRobotLoader().loadAsync(url);
 * scene.add(robot);
 * // DomeLight → IBL, or a factory hall for robots without one
 * await applyUsdEnvironment(robot, scene, { background: true, fallback: "factory" });
 * ```
 */

export {
  applyUsdEnvironment,
  createRoomEnvironment,
  environmentEulerFor,
  type ApplyUsdEnvironmentOptions,
  type EnvironmentFallback,
  type UsdEnvironment,
} from "./rendering/environment.js";
export {
  createFactoryEnvironment,
  FACTORY_KEY_INTENSITY,
  type FactoryEnvironmentOptions,
} from "./rendering/factoryEnvironment.js";
export {
  IrradianceGrid,
  type IrradianceGridOptions,
  type LightProbeGrid,
  type LightProbeGridConstructor,
} from "./rendering/IrradianceGrid.js";
export { decodeRadianceHdr, type RadianceHdrImage } from "./rendering/radianceHdr.js";
export { ReflectionProbe, type ReflectionProbeOptions } from "./rendering/ReflectionProbe.js";
export {
  applyRenderDefaults,
  softShadowMapType,
  type RenderDefaultsOptions,
  type RenderDefaultsTarget,
  type ToneMappingPreset,
} from "./rendering/renderDefaults.js";
