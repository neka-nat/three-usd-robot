#!/usr/bin/env python3
"""Deterministic headless capture of a three-usd-robot demo frame (M32).

    python3 scripts/reference/capture_demo.py <url> <out.png> \
        [--eye=x,y,z --target=x,y,z] [--size WxH] [--ao=0|1] [--traa=0|1] \
        [--env f] [--exposure f] [--js 'return v.scene.children.length'] [--gui] [--gpu]

A position that starts with a minus sign needs the `=`.
Works against `examples/vite-usd-inspector` and `examples/vite-webgpu-viewer`
(`npm run dev` first; the inspector serves /calibration/*.usda, e.g.
`http://127.0.0.1:5173/?asset=/calibration/rect_15000.usda`). It waits for the
status line and the textures, positions the camera, stops the render loop, draws one frame
through `window.__usdViewer.renderOnce()` and reads the WebGL canvas, so a
software-GL browser cannot race it. `--js` runs a snippet with the viewer
internals as `v` before rendering (its return value is printed).

Needs Playwright (`pip install playwright && playwright install chromium`).
Software GL via SwiftShader is fine (a frame takes seconds, not milliseconds);
`--gpu` uses the machine's GPU instead.
With TRAA enabled a single frame is dominated by its history — the script
switches it off unless `--traa=1`.
"""

from __future__ import annotations

import argparse
import json
import sys
import time

from playwright.sync_api import sync_playwright
from viewer import Viewer, launch


def vec(text: str) -> list[float]:
    return [float(v) for v in text.split(",")]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("url")
    parser.add_argument("out")
    parser.add_argument("--eye", type=vec)
    parser.add_argument("--target", type=vec)
    parser.add_argument("--size", default="1280x800")
    parser.add_argument("--ao", type=int)
    parser.add_argument("--traa", type=int, default=0)
    parser.add_argument("--env", type=float, help="scene.environmentIntensity override")
    parser.add_argument("--exposure", type=float, help="renderer.toneMappingExposure override")
    parser.add_argument("--js", help="snippet run with the viewer internals as `v` before rendering")
    parser.add_argument("--gui", action="store_true", help="keep helpers (grid) visible")
    parser.add_argument("--gpu", action="store_true", help="render on the GPU instead of SwiftShader")
    parser.add_argument("--timeout", type=float, default=300, help="seconds to wait for the asset")
    args = parser.parse_args()
    width, height = (int(v) for v in args.size.split("x"))

    with sync_playwright() as p:
        browser = launch(p, args.gpu)
        viewer = Viewer(browser, args.url, width, height, args.timeout)
        print("status:", viewer.status)
        if args.eye and args.target:
            viewer.js(
                "v.camera.position.set(...a[0]); v.controls.target.set(...a[1]); v.controls.update()",
                [args.eye, args.target],
            )
        if args.ao is not None:
            viewer.js("v.lighting.ambientOcclusion = a", bool(args.ao))
        viewer.js("if (v.post && v.post.traa !== a) { v.post.traa = a; v.rebuild(); }", bool(args.traa))
        if args.env is not None:
            viewer.js("v.scene.environmentIntensity = a; v.scene.backgroundIntensity = a", args.env)
        if args.exposure is not None:
            viewer.js("v.renderer.toneMappingExposure = a", args.exposure)
        if args.js:
            print("js:", json.dumps(viewer.js(args.js)))
        if not args.gui:
            viewer.hide_helpers()
        started = time.time()
        viewer.save(args.out)
        print(f"rendered one frame in {time.time() - started:.1f}s")
        browser.close()
    print("errors:", viewer.errors[:3])
    print("console:", [line[:200] for line in viewer.logs[:6]])
    return 1 if viewer.errors else 0


if __name__ == "__main__":
    sys.exit(main())
