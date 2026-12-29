import type { Mesh, MeshStandardMaterial, Object3D } from "three";
import type { RobotDescription } from "../robot/RobotDescription.js";
import { extractRobotDescription } from "../robot/RobotExtractor.js";
import { buildKinematicTree } from "../robot/buildKinematicTree.js";
import { isUnsupportedGprim } from "../schemas/usdGeom.js";
import { type AssetResolver, DefaultAssetResolver } from "../usd/AssetResolver.js";
import { Stage } from "../usd/Stage.js";
import { type BinarySource, type UsdSource, toBytes } from "../usd/bytes.js";
import { composeFile, composeLayer } from "../usd/composition.js";
import { CrateReader } from "../usd/crate/CrateReader.js";
import { crateToUsdaFile } from "../usd/crate/toUsdaFile.js";
import { loadMdlModules } from "../usd/mdl/loadMdlModules.js";
import { isZip, openUsdz } from "../usd/usdz.js";
import { bindCameras } from "./CameraBinding.js";
import { type AreaLightShadowOptions, bindLights, materialEmissionScale } from "./LightBinding.js";
import type { SurfacePreference } from "./MaterialBinding.js";
import {
  type BuildGprimOptions,
  type MaterialFactory,
  bindRobotMeshes,
  bindSceneMeshes,
} from "./MeshBinding.js";
import { createTextureProvider } from "./TextureBinding.js";
import { ThreeUsdRobot, type ThreeUsdRobotOptions, type WorldUpAxis } from "./ThreeUsdRobot.js";

export type ThreeUsdRobotLoaderOptions = {
  /** Resolver for references / payloads / sublayers (default {@link DefaultAssetResolver}). */
  assetResolver?: AssetResolver;
  /** Render visual meshes (M6). */
  loadVisuals?: boolean;
  /** Render collision meshes (M6). */
  loadCollisions?: boolean;
  /**
   * Also render gprims that belong to no link — the static scenery of a cell
   * that contains robots (floor, guarding, racking, …). Placed by their
   * authored stage transform. Default `false`; a stage with no articulation at
   * all (a pure static scene) defaults to `true` so it renders out of the box.
   */
  loadSceneGeometry?: boolean;
  /** Load diffuse textures referenced by materials (default `true`). */
  loadTextures?: boolean;
  /**
   * Bind `UsdLux` lights into the hierarchy (M25, default `true`) — even when
   * scene geometry is off, since they light the robot. Bound lights land on
   * {@link ThreeUsdRobot.lights}; DomeLights on {@link ThreeUsdRobot.domeLights}.
   */
  loadLights?: boolean;
  /**
   * Bind `UsdGeomCamera` prims into the hierarchy (M27, default `true`) —
   * they land on {@link ThreeUsdRobot.cameras}, link-mounted sensor cameras
   * following the joints.
   */
  loadCameras?: boolean;
  /**
   * How authored light emissions (`intensity × 2^exposure`) map to Three.js
   * intensities. `"auto"` (the default) detects Omniverse/RTX photometric
   * authoring — any light or dome above 100 — and scales the whole stage by
   * `0.001`, leaving unitless stages untouched; a number multiplies
   * emissions verbatim. The resolved multiplier lands on
   * {@link ThreeUsdRobot.lightIntensityScale}. See docs/lighting.md.
   */
  lightIntensityScale?: number | "auto";
  /**
   * How emitter sizes enter light intensities (M29): `"radiance"` follows
   * UsdLux / RTX (a sphere light of radius r becomes `π r² × intensity`
   * candela, `normalize` divides by the emitter area), `"point"` passes
   * `intensity` through unchanged, and `"auto"` (default) uses `"radiance"`
   * for photometric stages and `"point"` for unitless ones. See
   * docs/lighting.md.
   */
  lightEmitterModel?: "auto" | "radiance" | "point";
  /**
   * Anisotropic filtering requested on every material texture (M29, default
   * `16`; three clamps it to the device maximum). `1` disables it.
   */
  textureAnisotropy?: number;
  /**
   * Longest side a texture keeps, in pixels (M39, default `2048`). Larger
   * images are scaled down while they decode: official SimReady assets ship
   * 4096² maps, 85 MB of GPU memory each. `0` keeps every image as authored.
   */
  maxTextureSize?: number;
  /**
   * Which surface to read from a material that authors several (M39): `"mdl"`
   * (default) shows what Omniverse shows, `"preview"` the
   * `UsdPreviewSurface` most other tools use. A material that cannot be read
   * one way still falls back to the other.
   */
  surfacePreference?: SurfacePreference;
  /**
   * Flag meshes `castShadow` / `receiveShadow` and configure light shadows per
   * `ShadowAPI` (M25, default `true`). Costs nothing until a renderer enables
   * shadow maps.
   */
  shadows?: boolean;
  /**
   * Shadow proxies for RectLights / DiskLights (M30, default `true` with
   * `shadows`): three's `RectAreaLight` casts no shadow, so a co-located spot
   * light takes a share of the panel's emission and casts one. `false`
   * disables it; an object tunes `share` / `mapSize`. See docs/lighting.md.
   */
  areaLightShadows?: boolean | AreaLightShadowOptions;
  /**
   * Fit shadow cameras to the whole scene (default) or to the robot's links
   * only (M30, `"robot"`).
   */
  shadowFocus?: "scene" | "robot";
  /**
   * Render `BasisCurves` that author `widths` as tube meshes instead of
   * 1-px lines (default `false`, M18).
   */
  curveTubes?: boolean;
  /**
   * Target world up-axis. Any stage (Y-up or Z-up) is normalized into this
   * convention: `"Y"` for a standard three.js scene (the default behavior),
   * `"Z"` for a robotics-style Z-up world, `"keep"` to leave the authored
   * orientation. Takes precedence over {@link upAxisConversion}.
   */
  worldUp?: WorldUpAxis;
  /**
   * Legacy up-axis correction (M9). Default `"auto"` ≡ `worldUp: "Y"`.
   * @deprecated Use {@link worldUp}.
   */
  upAxisConversion?: "auto" | "Y" | "Z" | "none";
  /** Extra uniform scale multiplied with `metersPerUnit` (M9). */
  unitScale?: number;
  /** Clamp `setJointValue` to authored limits (default `true`). */
  clampJointLimits?: boolean;
  /** Seed joints from drive targets / joint state (M9). */
  applyDriveTargetsAsInitialPose?: boolean;
  /**
   * Diagnose {@link ThreeUsdRobot.setLinkTransforms} poses against the joint
   * constraints and warn once per baked session past tolerance (default
   * 1 mm anchor / 0.01 rad axis).
   */
  debugBakedTransforms?: ThreeUsdRobotOptions["debugBakedTransforms"];
  /** Override the robot name. */
  robotName?: string;
  /** Receives non-fatal load diagnostics. */
  onWarn?: (message: string) => void;
  /**
   * Overrides material creation for mesh-like gprims (M22) — e.g. the TSL
   * MaterialX factory from `three-usd-robot/nodes`. Return `null` per prim to
   * keep the default `UsdShade` resolution.
   */
  materialFactory?: MaterialFactory;
};

/** A composed stage plus the context needed to bind its meshes and textures. */
type OpenedStage = { stage: Stage; baseUrl: string; resolver: AssetResolver };

/**
 * Materials whose emission is a photometric radiance (Omniverse nits, M29) —
 * flagged by the mesh binder so the loader can calibrate them with the lights.
 */
function photometricEmissives(root: Object3D): MeshStandardMaterial[] {
  const found = new Set<MeshStandardMaterial>();
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const standard = material as MeshStandardMaterial;
      if (standard.userData.emissivePhotometric && typeof standard.emissiveIntensity === "number") {
        found.add(standard);
      }
    }
  });
  return [...found];
}

/**
 * Loads Isaac Sim / OpenUSD robot assets into a controllable {@link ThreeUsdRobot}.
 *
 * Assets load by URL ({@link loadAsync}) or from in-memory content
 * ({@link parse} — USDA text, `ArrayBuffer`, typed array, or `Blob`/`File`).
 * Composition (references / payloads / sublayers, M8) is resolved through an
 * {@link AssetResolver}. Mesh rendering is M6; unit / up-axis / initial-pose
 * handling is M9; USDC and variants are M10.
 */
export class ThreeUsdRobotLoader {
  readonly options: ThreeUsdRobotLoaderOptions;

  constructor(options: ThreeUsdRobotLoaderOptions = {}) {
    this.options = options;
  }

  private get resolver(): AssetResolver {
    return this.options.assetResolver ?? new DefaultAssetResolver();
  }

  /**
   * Fetch an asset by URL and build the robot. `.usdz` packages are unzipped and
   * composed from their entries; everything else is sniffed for the zip / crate
   * magic and parsed as USDZ, binary USDC, or USDA text.
   */
  async loadAsync(url: string): Promise<ThreeUsdRobot> {
    const bytes = await this.fetchRootBytes(url);
    // Extension first: sniffing only sees offset 0, the extension also covers
    // zip archives with a prefix (fflate reads the central directory anyway).
    if (/\.usdz$/i.test(url)) return this.parseUsdz(bytes);
    return this.parse(bytes, url);
  }

  private async fetchRootBytes(url: string): Promise<Uint8Array> {
    const resolver = this.resolver;
    if (resolver.fetchBytes) return resolver.fetchBytes(url);
    return new TextEncoder().encode(await resolver.fetchText(url));
  }

  /**
   * Build a robot from in-memory content — no fetch involved. Accepts USDA
   * source text, or an `ArrayBuffer` / typed array / `Blob` (e.g. a dropped
   * `File`) holding USDA text, a binary crate, or a `.usdz` package; binary
   * input is sniffed for the zip / crate magic. `baseUrl` anchors relative
   * references, payloads, and texture paths of non-package input.
   */
  async parse(data: UsdSource, baseUrl = ""): Promise<ThreeUsdRobot> {
    return this.buildFromStage(await this.openSource(data, baseUrl));
  }

  /** Build a robot from a `.usdz` package (bytes, `ArrayBuffer`, or `Blob`). */
  async parseUsdz(data: BinarySource): Promise<ThreeUsdRobot> {
    return this.buildFromStage(await this.openUsdzStage(await toBytes(data)));
  }

  /** Build a robot from a binary crate (`.usdc` / binary `.usd`). */
  async parseCrate(data: BinarySource, baseUrl = ""): Promise<ThreeUsdRobot> {
    const stage = await this.composeStageFromBytes(await toBytes(data), baseUrl, this.resolver);
    return this.buildFromStage({ stage, baseUrl, resolver: this.resolver });
  }

  /**
   * Parse + compose in-memory content (same formats as {@link parse}) into the
   * Three.js-independent robot IR.
   */
  async parseRobotDescription(data: UsdSource, baseUrl = ""): Promise<RobotDescription> {
    const { stage } = await this.openSource(data, baseUrl);
    return extractRobotDescription(stage, this.extractOptions());
  }

  /** Sniff in-memory content (text / zip / crate) and compose it into a stage. */
  private async openSource(data: UsdSource, baseUrl: string): Promise<OpenedStage> {
    const resolver = this.resolver;
    if (typeof data === "string") {
      return { stage: await this.composeStage(data, baseUrl, resolver), baseUrl, resolver };
    }
    const bytes = await toBytes(data);
    if (isZip(bytes)) return this.openUsdzStage(bytes);
    const stage = CrateReader.isCrate(bytes)
      ? await this.composeStageFromBytes(bytes, baseUrl, resolver)
      : await this.composeStage(new TextDecoder().decode(bytes), baseUrl, resolver);
    return { stage, baseUrl, resolver };
  }

  private async openUsdzStage(bytes: Uint8Array): Promise<OpenedStage> {
    const pkg = openUsdz(bytes);
    // The root layer of a usdz is typically binary USDC — sniff, don't assume text.
    const rootBytes = await pkg.resolver.fetchBytes(pkg.rootEntry);
    const stage = await this.composeStageFromBytes(rootBytes, pkg.rootEntry, pkg.resolver);
    return { stage, baseUrl: pkg.rootEntry, resolver: pkg.resolver };
  }

  private async buildFromStage({ stage, baseUrl, resolver }: OpenedStage): Promise<ThreeUsdRobot> {
    const robot = extractRobotDescription(stage, this.extractOptions());
    const tree = buildKinematicTree(robot);
    const robot3d = new ThreeUsdRobot(robot, tree, this.robotOptions());
    robot3d.stage = stage;
    // For deferred asset fetches (M26): dome HDRIs load through the same
    // resolver, so relative CDN paths and `.usdz` entries keep working.
    robot3d.assetContext = { resolver, baseUrl };

    const loadVisuals = this.options.loadVisuals ?? true;
    const loadCollisions = this.options.loadCollisions ?? false;
    // A stage with no articulation at all is a pure static scene; default to
    // drawing its geometry — otherwise the load would be silently empty.
    const isStaticScene =
      Object.keys(robot.links).length === 0 && Object.keys(robot.joints).length === 0;
    if (isStaticScene && this.options.loadSceneGeometry === undefined) {
      this.options.onWarn?.(
        "no articulation found (0 links / 0 joints); rendering the stage as static scene geometry",
      );
    }
    const loadScene = this.options.loadSceneGeometry ?? isStaticScene;
    const shadows = this.options.shadows ?? true;
    const onWarn = this.options.onWarn;
    if (loadVisuals || loadCollisions || loadScene) {
      const { textureAnisotropy, maxTextureSize, surfacePreference } = this.options;
      const { curveTubes, materialFactory } = this.options;
      const unload = new AbortController();
      robot3d.addEventListener("dispose", () => unload.abort());
      const textureProvider =
        (this.options.loadTextures ?? true)
          ? createTextureProvider(resolver, baseUrl, onWarn, {
              signal: unload.signal,
              ...(textureAnisotropy !== undefined ? { anisotropy: textureAnisotropy } : {}),
              ...(maxTextureSize !== undefined ? { maxSize: maxTextureSize } : {}),
            })
          : undefined;
      // Prefetch referenced `.mdl` modules (M20) — wrapper materials often
      // carry the whole look while the USD shader authors no inputs at all.
      const mdl = await loadMdlModules(stage, resolver, baseUrl);
      const gprimOptions: BuildGprimOptions = {
        materialCache: new Map(),
        ...(textureProvider ? { textureProvider } : {}),
        ...(curveTubes ? { curveTubes } : {}),
        ...(onWarn ? { onWarn } : {}),
        ...(mdl ? { mdl } : {}),
        ...(surfacePreference ? { surfacePreference } : {}),
        ...(materialFactory ? { materialFactory } : {}),
        ...(shadows ? { shadows } : {}),
      };
      if (loadVisuals || loadCollisions) {
        bindRobotMeshes(stage, robot3d, robot, { loadVisuals, loadCollisions, ...gprimOptions });
      }
      if (loadScene) bindSceneMeshes(stage, robot3d, robot, gprimOptions);
      if (textureProvider) robot3d.texturesReady = textureProvider.settled();
      this.warnUnsupportedGprims(stage);
    }
    // Photometric emissive materials (Omniverse nits, M29) count toward the
    // "auto" calibration and follow the resolved scale afterwards.
    const emissive = photometricEmissives(robot3d);
    const additionalEmissions = emissive.map((m) => m.emissiveIntensity);
    const lightIntensityScale = this.options.lightIntensityScale ?? "auto";
    let emissionScale = materialEmissionScale(lightIntensityScale, additionalEmissions);
    if (this.options.loadLights ?? true) {
      // After mesh binding: lights anchor to the mirrored scenery groups and
      // shadow cameras fit the bound geometry (M25).
      const emitterModel = this.options.lightEmitterModel;
      const shadowFocus = this.options.shadowFocus;
      const bound = bindLights(stage, robot3d, {
        lightIntensityScale,
        additionalEmissions,
        ...(shadows ? { shadows, areaLightShadows: this.options.areaLightShadows ?? true } : {}),
        ...(shadowFocus ? { shadowFocus } : {}),
        ...(onWarn ? { onWarn } : {}),
        ...(emitterModel ? { emitterModel } : {}),
      });
      robot3d.lights = bound.lights;
      robot3d.domeLights = bound.domes;
      // The resolved multiplier ("auto" → 0.001 or 1) — applyUsdEnvironment
      // defaults to it so the dome environment stays in balance (M26).
      robot3d.lightIntensityScale = bound.appliedIntensityScale;
      robot3d.lightEmitterModel = bound.emitterModel;
      emissionScale = bound.appliedIntensityScale;
    }
    for (const material of emissive) {
      material.emissiveIntensity *= emissionScale;
      material.userData.emissiveIntensityScale = emissionScale;
    }
    if (this.options.loadCameras ?? true) {
      robot3d.cameras = bindCameras(stage, robot3d, {
        ...(onWarn ? { onWarn } : {}),
      });
    }
    return robot3d;
  }

  /** Surface recognized-but-unrenderable gprim schemas instead of silence (M18). */
  private warnUnsupportedGprims(stage: Stage): void {
    const firstByType = new Map<string, string>();
    for (const prim of stage.Traverse()) {
      const type = prim.GetTypeName();
      if (isUnsupportedGprim(prim) && !firstByType.has(type)) {
        firstByType.set(type, prim.GetPath());
      }
    }
    for (const [type, path] of firstByType) {
      this.options.onWarn?.(`${type} gprims are not supported yet; skipping (e.g. ${path})`);
    }
  }

  private async composeStage(
    text: string,
    baseUrl: string,
    resolver: AssetResolver,
  ): Promise<Stage> {
    const composeOptions = this.options.onWarn ? { onWarn: this.options.onWarn } : {};
    return Stage.OpenFromFile(await composeLayer(text, baseUrl, resolver, composeOptions));
  }

  /** Compose a layer from raw bytes, sniffing binary crate vs USDA text. */
  private async composeStageFromBytes(
    bytes: Uint8Array,
    baseUrl: string,
    resolver: AssetResolver,
  ): Promise<Stage> {
    const composeOptions = this.options.onWarn ? { onWarn: this.options.onWarn } : {};
    const composed = CrateReader.isCrate(bytes)
      ? await composeFile(
          crateToUsdaFile(new CrateReader(bytes)),
          baseUrl,
          resolver,
          composeOptions,
        )
      : await composeLayer(new TextDecoder().decode(bytes), baseUrl, resolver, composeOptions);
    return Stage.OpenFromFile(composed);
  }

  private robotOptions(): ThreeUsdRobotOptions {
    return {
      ...(this.options.worldUp
        ? { worldUp: this.options.worldUp }
        : { upAxisConversion: this.options.upAxisConversion ?? "auto" }),
      ...(this.options.clampJointLimits !== undefined
        ? { clampJointLimits: this.options.clampJointLimits }
        : {}),
      ...(this.options.unitScale !== undefined ? { unitScale: this.options.unitScale } : {}),
      ...(this.options.applyDriveTargetsAsInitialPose !== undefined
        ? { applyInitialPose: this.options.applyDriveTargetsAsInitialPose }
        : {}),
      ...(this.options.debugBakedTransforms !== undefined
        ? { debugBakedTransforms: this.options.debugBakedTransforms }
        : {}),
    };
  }

  private extractOptions(): { robotName?: string; onWarn?: (message: string) => void } {
    return {
      ...(this.options.robotName !== undefined ? { robotName: this.options.robotName } : {}),
      ...(this.options.onWarn !== undefined ? { onWarn: this.options.onWarn } : {}),
    };
  }
}
