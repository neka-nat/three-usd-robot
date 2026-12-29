import * as THREE from "three";
import type { WebGPURenderer } from "three/webgpu";
import { afterEach, describe, expect, it } from "vitest";
import { ThreeUsdRobotLoader } from "../src/index.js";
import { registerRtxToneMapping } from "../src/nodes.js";
import {
  type RenderDefaultsTarget,
  applyRenderDefaults,
  softShadowMapType,
} from "../src/rendering.js";

function fakeRenderer(): RenderDefaultsTarget {
  return {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    shadowMap: { enabled: false, type: THREE.PCFShadowMap },
  };
}

describe("applyRenderDefaults (M28)", () => {
  it("installs ACES and soft shadow maps by default, leaving exposure alone", () => {
    const renderer = fakeRenderer();
    renderer.toneMappingExposure = 0.7;
    applyRenderDefaults(renderer);
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(renderer.shadowMap.enabled).toBe(true);
    // PCFSoftShadowMap up to r181; PCFShadowMap (soft since r182) after (M29).
    expect(renderer.shadowMap.type).toBe(softShadowMapType());
    expect(renderer.toneMappingExposure).toBe(0.7);
  });

  it("maps the tone-mapping presets", () => {
    const renderer = fakeRenderer();
    applyRenderDefaults(renderer, { toneMapping: "AgX" });
    expect(renderer.toneMapping).toBe(THREE.AgXToneMapping);
    applyRenderDefaults(renderer, { toneMapping: "neutral" });
    expect(renderer.toneMapping).toBe(THREE.NeutralToneMapping);
    applyRenderDefaults(renderer, { toneMapping: "none" });
    expect(renderer.toneMapping).toBe(THREE.NoToneMapping);
  });

  it("keeps shadow maps untouched with shadows: false", () => {
    const renderer = fakeRenderer();
    applyRenderDefaults(renderer, { shadows: false });
    expect(renderer.shadowMap.enabled).toBe(false);
  });

  it("takes exposure as a number or as a UsdGeomCamera description", async () => {
    const renderer = fakeRenderer();
    applyRenderDefaults(renderer, { exposure: 0.25 });
    expect(renderer.toneMappingExposure).toBeCloseTo(0.25, 9);

    const robot = await new ThreeUsdRobotLoader().parse(`#usda 1.0
(
    defaultPrim = "W"
)

def Xform "W"
{
    def Camera "cam"
    {
        float exposure = 1
        float exposure:iso = 200
        float exposure:time = 0.02
        float exposure:fStop = 2
    }
}
`);
    applyRenderDefaults(renderer, { exposure: robot.cameras[0]!.userData.usdCamera });
    // time 0.02 × iso 200/100 ÷ fStop² 4 × 2^1
    expect(renderer.toneMappingExposure).toBeCloseTo(0.02, 9);
  });
});

describe('toneMapping "RTX" (M40)', () => {
  const chunks = THREE.ShaderChunk as Record<string, string>;
  const original = chunks.tonemapping_pars_fragment!;
  afterEach(() => {
    chunks.tonemapping_pars_fragment = original;
  });

  it("fills in three's placeholder curve, once", () => {
    const renderer = fakeRenderer();
    applyRenderDefaults(renderer, { toneMapping: "RTX" });
    expect(renderer.toneMapping).toBe(THREE.CustomToneMapping);
    const patched = chunks.tonemapping_pars_fragment!;
    expect(patched).toMatch(/vec3 CustomToneMapping\( vec3 color \) \{\s*color \*= 0\.83/);
    // Only the curve of CustomToneMapping changes.
    expect(patched).toContain("vec3 ACESFilmicToneMapping");
    expect(patched.match(/vec3 CustomToneMapping/g)).toHaveLength(1);

    applyRenderDefaults(renderer, { toneMapping: "RTX" });
    expect(chunks.tonemapping_pars_fragment).toBe(patched);
  });

  it("does not replace a curve of the app", () => {
    const own = "vec3 CustomToneMapping( vec3 color ) { return color * 2.0; }";
    chunks.tonemapping_pars_fragment = own;
    const renderer = fakeRenderer();
    const warnings: string[] = [];
    applyRenderDefaults(renderer, { toneMapping: "RTX", onWarn: (m) => warnings.push(m) });
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(chunks.tonemapping_pars_fragment).toBe(own);
    expect(warnings).toHaveLength(1);
  });

  it("asks for registerRtxToneMapping on a WebGPURenderer", () => {
    const curves = new Map<THREE.ToneMapping, unknown>();
    const renderer = {
      ...fakeRenderer(),
      isWebGPURenderer: true,
      library: {
        getToneMappingFunction: (type: THREE.ToneMapping) => curves.get(type) ?? null,
        addToneMapping: (curve: unknown, type: THREE.ToneMapping) => curves.set(type, curve),
      },
    };
    const warnings: string[] = [];
    applyRenderDefaults(renderer, { toneMapping: "RTX", onWarn: (m) => warnings.push(m) });
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(warnings[0]).toContain("registerRtxToneMapping");

    registerRtxToneMapping(renderer as unknown as WebGPURenderer);
    applyRenderDefaults(renderer, { toneMapping: "RTX" });
    expect(renderer.toneMapping).toBe(THREE.CustomToneMapping);
    expect(chunks.tonemapping_pars_fragment).toBe(original);
  });
});
