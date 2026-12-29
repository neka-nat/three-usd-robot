/**
 * Ambient occlusion for `EffectComposer` on `WebGLRenderer`.
 *
 * three.js dropped its WebGL passes for this (`GTAOPass`, `SAOPass`,
 * `SSAOPass`) in r188. This one stands alone — copy the file into your app; it
 * runs on every three release the library supports — and it needs no second
 * draw of the scene: positions and normals come from the depth buffer that the
 * `RenderPass` leaves behind, so the composer's target must carry a depth
 * texture:
 *
 * ```ts
 * const target = new THREE.WebGLRenderTarget(width, height, {
 *   type: THREE.HalfFloatType,
 *   samples: 4,
 *   depthTexture: new THREE.DepthTexture(width, height),
 * });
 * const composer = new EffectComposer(renderer, target);
 * composer.addPass(new RenderPass(scene, camera));
 * composer.addPass(new AmbientOcclusionPass(camera));
 * composer.addPass(new OutputPass());
 * ```
 *
 * The visibility integral is GTAO (Jimenez et al. 2016, "Practical Realtime
 * Strategies for Accurate Indirect Occlusion"): slices through the view vector,
 * the highest horizon on either side, and the cosine-weighted arc in between.
 */

import * as THREE from "three";
import { FullScreenQuad, Pass } from "three/addons/postprocessing/Pass.js";

const vertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** Depth buffer → view-space position and normal. */
const viewSpace = /* glsl */ `
varying vec2 vUv;
uniform highp sampler2D tDepth;
uniform mat4 projectionInverse;
uniform vec2 resolution;

float depthAt(vec2 uv) {
  return textureLod(tDepth, uv, 0.0).r;
}
vec3 viewPosition(vec2 uv, float depth) {
  vec4 p = projectionInverse * vec4(vec3(uv, depth) * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
vec3 viewPosition(vec2 uv) {
  return viewPosition(uv, depthAt(uv));
}
// The step along one screen axis, taken on the side whose depths continue the
// surface: at a silhouette the other side belongs to something else.
vec3 tangent(vec2 uv, vec3 center, float depth, vec2 texel) {
  float a1 = depthAt(uv - texel), a2 = depthAt(uv - 2.0 * texel);
  float b1 = depthAt(uv + texel), b2 = depthAt(uv + 2.0 * texel);
  return abs(2.0 * a1 - a2 - depth) < abs(2.0 * b1 - b2 - depth)
    ? center - viewPosition(uv - texel, a1)
    : viewPosition(uv + texel, b1) - center;
}
vec3 viewNormal(vec2 uv, vec3 center, float depth) {
  vec2 texel = 1.0 / resolution;
  return normalize(cross(
    tangent(uv, center, depth, vec2(texel.x, 0.0)),
    tangent(uv, center, depth, vec2(0.0, texel.y))
  ));
}`;

const occlusionShader = /* glsl */ `
#include <common>
${viewSpace}
uniform mat4 projection;
uniform float radius;

void main() {
  gl_FragColor = vec4(1.0);
  float depth = depthAt(vUv);
  if (depth >= 1.0) return;
  vec3 center = viewPosition(vUv, depth);
  vec3 normal = viewNormal(vUv, center, depth);
  bool perspective = projection[2][3] == -1.0;
  vec3 view = perspective ? normalize(-center) : vec3(0.0, 0.0, 1.0);

  // The radius in pixels, bounded: up close a large one would skip over detail.
  float reach = radius * projection[1][1] * 0.5 * resolution.y / (perspective ? -center.z : 1.0);
  reach = min(reach, 0.25 * resolution.y);
  if (reach < 1.0) return;

  // 4 × 4 pixels share one set of directions and offsets; the blur joins them.
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  float turn = float(((pixel.x + pixel.y) & 3) * 4 + (pixel.x & 3)) / 16.0;
  float shift = (float((pixel.y - pixel.x) & 3) + 0.5) / 4.0;

  float visibility = 0.0;
  for (int slice = 0; slice < SLICES; slice++) {
    float angle = PI * (float(slice) + turn) / float(SLICES);
    vec2 direction = vec2(cos(angle), sin(angle));
    vec3 along = vec3(direction, 0.0) - dot(vec3(direction, 0.0), view) * view;
    vec3 axis = normalize(cross(along, view));
    vec3 projected = normal - axis * dot(normal, axis);
    float weight = length(projected);
    float cosine = clamp(dot(projected, view) / max(weight, 1e-4), 0.0, 1.0);
    float tilt = sign(dot(along, projected)) * acos(cosine);

    // Horizons start at the surface's own tangent plane.
    vec2 lowest = vec2(cos(tilt + PI * 0.5), cos(tilt - PI * 0.5));
    vec2 horizon = lowest;
    for (int i = 0; i < STEPS; i++) {
      float t = (float(i) + shift) / float(STEPS);
      vec2 offset = direction * max(t * t * reach, float(i) + 1.0) / resolution;
      vec3 a = viewPosition(vUv + offset) - center;
      vec3 b = viewPosition(vUv - offset) - center;
      vec2 distance = max(vec2(length(a), length(b)), 1e-6);
      vec2 near = clamp(2.0 - 2.0 * distance / radius, 0.0, 1.0);
      vec2 cosines = vec2(dot(a, view), dot(b, view)) / distance;
      horizon = max(horizon, mix(lowest, cosines, near));
    }
    vec2 h = acos(clamp(horizon, -1.0, 1.0)) * vec2(1.0, -1.0);
    vec2 arc = cosine + 2.0 * h * sin(tilt) - cos(2.0 * h - tilt);
    visibility += weight * 0.25 * (arc.x + arc.y);
  }
  gl_FragColor = vec4(vec3(clamp(visibility / float(SLICES), 0.0, 1.0)), 1.0);
}`;

/** Average the 4 × 4 pattern within one surface. */
const blurShader = /* glsl */ `
${viewSpace}
uniform sampler2D tOcclusion;
uniform float radius;

void main() {
  gl_FragColor = vec4(1.0);
  float depth = depthAt(vUv);
  if (depth >= 1.0) return;
  vec3 center = viewPosition(vUv, depth);
  vec3 normal = viewNormal(vUv, center, depth);
  float sum = 0.0;
  float total = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 uv = vUv + vec2(x, y) / resolution;
      // Five taps span the four-pixel pattern: the outer two count half each.
      float w = (abs(x) == 2 ? 0.5 : 1.0) * (abs(y) == 2 ? 0.5 : 1.0);
      w *= max(1.0 - abs(dot(viewPosition(uv) - center, normal)) / (0.1 * radius), 0.0);
      sum += w * textureLod(tOcclusion, uv, 0.0).r;
      total += w;
    }
  }
  if (total > 0.0) gl_FragColor = vec4(vec3(sum / total), 1.0);
}`;

const applyShader = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tOcclusion;
uniform float strength;

void main() {
  gl_FragColor = vec4(vec3(mix(1.0, textureLod(tOcclusion, vUv, 0.0).r, strength)), 1.0);
}`;

export class AmbientOcclusionPass extends Pass {
  /** How far occluders reach, in world units. */
  radius = 0.25;
  /**
   * How much of the occlusion darkens the image, 0–1. A post pass cannot tell
   * direct light from ambient, so the full value darkens lit surfaces too much.
   */
  strength = 0.7;

  readonly #raw = occlusionTarget();
  readonly #blurred = occlusionTarget();
  readonly #uniforms = {
    tDepth: { value: null as THREE.Texture | null },
    tOcclusion: { value: null as THREE.Texture | null },
    projection: { value: new THREE.Matrix4() },
    projectionInverse: { value: new THREE.Matrix4() },
    resolution: { value: new THREE.Vector2(1, 1) },
    radius: { value: 0 },
    strength: { value: 0 },
  };
  readonly #gtao = this.#material(occlusionShader, { defines: { SLICES: 3, STEPS: 4 } });
  readonly #blur = this.#material(blurShader);
  readonly #apply = this.#material(applyShader, {
    // Multiplies what the target already holds.
    blending: THREE.CustomBlending,
    blendSrc: THREE.DstColorFactor,
    blendDst: THREE.ZeroFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
  readonly #quad = new FullScreenQuad();

  constructor(readonly camera: THREE.PerspectiveCamera | THREE.OrthographicCamera) {
    super();
    this.needsSwap = false; // darkens the image in place
  }

  override setSize(width: number, height: number): void {
    this.#raw.setSize(width, height);
    this.#blurred.setSize(width, height);
    this.#uniforms.resolution.value.set(width, height);
  }

  override render(
    renderer: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const depth = readBuffer.depthTexture;
    if (!depth) throw new Error("AmbientOcclusionPass: the composer's target needs a depthTexture");
    const uniforms = this.#uniforms;
    uniforms.tDepth.value = depth;
    uniforms.projection.value.copy(this.camera.projectionMatrix);
    uniforms.projectionInverse.value.copy(this.camera.projectionMatrixInverse);
    uniforms.radius.value = this.radius;
    uniforms.strength.value = this.strength;

    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    this.#draw(renderer, this.#gtao, this.#raw);
    uniforms.tOcclusion.value = this.#raw.texture;
    this.#draw(renderer, this.#blur, this.#blurred);
    uniforms.tOcclusion.value = this.#blurred.texture;
    this.#draw(renderer, this.#apply, readBuffer);
    renderer.autoClear = autoClear;
  }

  #material(
    fragmentShader: string,
    parameters: THREE.ShaderMaterialParameters = {},
  ): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: this.#uniforms,
      vertexShader,
      fragmentShader,
      depthTest: false,
      depthWrite: false,
      ...parameters,
    });
  }

  #draw(
    renderer: THREE.WebGLRenderer,
    material: THREE.ShaderMaterial,
    target: THREE.WebGLRenderTarget,
  ): void {
    this.#quad.material = material;
    renderer.setRenderTarget(target);
    this.#quad.render(renderer);
  }

  override dispose(): void {
    this.#raw.dispose();
    this.#blurred.dispose();
    this.#gtao.dispose();
    this.#blur.dispose();
    this.#apply.dispose();
    this.#quad.dispose();
  }
}

function occlusionTarget(): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(1, 1, {
    format: THREE.RedFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
  });
}
