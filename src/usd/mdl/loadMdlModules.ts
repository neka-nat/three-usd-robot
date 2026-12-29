/**
 * Prefetches and parses the `.mdl` modules referenced by a stage's MDL shaders.
 *
 * Shaders authored from MDL (`info:mdl:sourceAsset`) often carry **no** USD
 * inputs at all — their look lives in a wrapper module shipped next to the
 * asset (`export material X(*) = OmniPBR(...)`). Fetching those modules up
 * front lets {@link resolveBoundMaterial} read the wrapper arguments and
 * declaration defaults. Modules that can't be fetched (typically the
 * Omniverse-core `OmniPBR.mdl`, which lives in the DCC's search path, not next
 * to the asset) are skipped silently — resolution then falls back to authored
 * inputs plus the name-based family mapping.
 */

import { AssetPath } from "../../parser/ast.js";
import type { AssetResolver } from "../AssetResolver.js";
import type { Stage } from "../Stage.js";
import {
  type MdlModule,
  type MdlModuleProvider,
  type MdlValue,
  isMdlTexture,
  parseMdl,
} from "./parseMdl.js";

/** Authored `info:mdl:sourceAsset` paths of every MDL shader on the stage. */
export function collectMdlAssetPaths(stage: Stage): string[] {
  return [...new Set(mdlSourceAssets(stage).map((asset) => asset.path))];
}

function mdlSourceAssets(stage: Stage): AssetPath[] {
  const assets: AssetPath[] = [];
  for (const prim of stage.Traverse()) {
    if (prim.GetTypeName() !== "Shader") continue;
    const asset = prim.GetAttribute("info:mdl:sourceAsset").Get();
    if (asset instanceof AssetPath && asset.path) assets.push(asset);
  }
  return assets;
}

/**
 * Fetch + parse each referenced `.mdl` module through the resolver, keyed by
 * where it lives: the location its own layer resolved it to, or — on a stage
 * opened without composition — the authored path against `baseUrl`. Texture
 * literals inside a module are anchored at the module. Returns `undefined`
 * when the stage references no MDL modules or none could be fetched.
 */
export async function loadMdlModules(
  stage: Stage,
  resolver: AssetResolver,
  baseUrl: string,
): Promise<MdlModuleProvider | undefined> {
  const locate = (assetPath: string, resolvedPath?: string): string | undefined => {
    if (resolvedPath !== undefined) return resolvedPath;
    try {
      return resolver.resolve(assetPath, baseUrl);
    } catch {
      return undefined;
    }
  };
  const urls = new Set<string>();
  for (const asset of mdlSourceAssets(stage)) {
    const url = locate(asset.path, asset.resolvedPath);
    if (url !== undefined) urls.add(url);
  }
  const modules = new Map<string, MdlModule>();
  await Promise.all(
    [...urls].map(async (url) => {
      try {
        const module = parseMdl(await resolver.fetchText(url));
        if (module.materials.size === 0) return;
        anchorTextures(module, resolver, url);
        modules.set(url, module);
      } catch {
        // Unfetchable module — authored inputs still apply.
      }
    }),
  );
  if (modules.size === 0) return undefined;
  return (assetPath, resolvedPath) => {
    const url = locate(assetPath, resolvedPath);
    return url === undefined ? undefined : modules.get(url);
  };
}

/** Resolve the texture literals of a module against the module itself. */
function anchorTextures(module: MdlModule, resolver: AssetResolver, url: string): void {
  const anchor = (values: Iterable<MdlValue>) => {
    for (const value of values) {
      if (!isMdlTexture(value)) continue;
      try {
        value.resolvedPath = resolver.resolve(value.assetPath, url);
      } catch {
        // Left unresolved; the texture provider reports it.
      }
    }
  };
  for (const decl of module.materials.values()) {
    anchor(decl.defaults.values());
    anchor(decl.args.values());
    anchor(decl.let?.textures ?? []);
  }
}
