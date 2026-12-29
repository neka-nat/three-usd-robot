#!/usr/bin/env python3
"""Compare official Isaac assets with the RTX thumbnails NVIDIA ships beside them (M39).

    python3 scripts/reference/thumbnails.py [--viewer http://127.0.0.1:5173] [--gpu] \
        [--only forklift,conveyor] [--out out/thumbnails] \
        [--json result.json] [--baseline scripts/reference/thumbnails.json]

Start the inspector first (`cd examples/vite-usd-inspector && npm run dev`).
Each asset is captured from the thumbnail's three-quarter view. The cameras do
not match to the pixel, so the score compares the colors of the two objects,
not their pixels: the sliced Wasserstein distance between the CIELAB values of
both foregrounds (0 = same colors in the same amounts; the unit is that of
dE76). Beside it stand the 10th / 50th / 90th percentile of the lightness.

`--out` keeps the captures and `sheet.png` (RTX above, this library below).
`--baseline` fails when an asset got worse than the stored result by more than
`--tolerance`; `--json` writes a new one.

Needs numpy, Pillow and Playwright, and access to NVIDIA's public asset CDN.
"""

from __future__ import annotations

import argparse
import io
import json
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from compare import rgb_to_lab
from PIL import Image
from playwright.sync_api import sync_playwright
from viewer import Viewer, launch

CDN = "https://omniverse-content-production.s3-us-west-2.amazonaws.com/Assets/Isaac/6.3/Isaac"
ASSETS = {
    "forklift": "SimReady/Industrial/Warehouse/Equipment/Sm_Vehicle_Forklift_Orange_A01_01/2026.10.10/sm_vehicle_forklift_orange_a01_01.usd",
    "conveyor": "SimReady/Industrial/Warehouse/Equipment/Warehouse_ConveyorBelt_A08/2026.11.16/sm_warehouse_conveyorBelt_a08_01.usda",
    "compressor": "SimReady/Industrial/Equipment/AirSystem_Compressor_A01/2026.10.08/sm_airSystem_compressor_a01_01.usd",
    "guard": "SimReady/Industrial/Safety/Sm_Wire_MachineGuard_A02_01/2026.10.09/sm_wire_machineGuard_a02_01.usd",
    "switchgear": "SimReady/OEMs/Vertiv/1800A_MSB/2026.10.22/_1800A_MSB_main.usd",
    "crx10ia_l": "Robots/Fanuc/crx10ia_l/crx10ia_l.usd",
    "ur10e": "Robots/UniversalRobots/ur10e/ur10e.usd",
    "kr210": "Robots/Kuka/KR210_L150/kr210_l150.usd",
}
SIZE = 700
# The thumbnails' camera, in the viewer's Y-up frame.
VIEW = {"azimuth": -45, "elevation": 35, "fov": 20, "zoom": 0.92}
FIT = """
v.robot.updateMatrixWorld(true);
let box;
v.robot.traverse((o) => {
  if (!o.isMesh || !o.visible) return;
  o.geometry.computeBoundingBox();
  const b = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld);
  if (Number.isFinite(b.min.x)) box = box ? box.union(b) : b;
});
const [azimuth, elevation, half] = [a.azimuth, a.elevation, a.fov / 2].map((d) => (d * Math.PI) / 180);
const center = box.min.clone().add(box.max).multiplyScalar(0.5);
const distance = ((box.min.distanceTo(box.max) / 2) * a.zoom) / Math.sin(half);
v.camera.fov = a.fov;
v.camera.near = distance / 200;
v.camera.far = distance * 40;
v.camera.position.set(
  center.x + distance * Math.cos(elevation) * Math.cos(azimuth),
  center.y + distance * Math.sin(elevation),
  center.z + distance * Math.cos(elevation) * Math.sin(azimuth),
);
v.camera.updateProjectionMatrix();
v.controls.target.copy(center);
v.controls.update();
"""


def fetch_thumbnail(root: str, asset: str) -> Image.Image:
    folder, name = asset.rsplit("/", 1)
    url = f"{root}/{urllib.parse.quote(folder)}/.thumbs/256x256/{urllib.parse.quote(name)}.png"
    with urllib.request.urlopen(url, timeout=30) as response:
        return Image.open(io.BytesIO(response.read())).convert("RGB")


def foreground(image: Image.Image) -> np.ndarray:
    """CIELAB values of the object, told apart from the plain backdrop.

    What is darker than the backdrop but of its tint is left out: that is the
    ground's shadow and reflection (and the blackest parts of the object).
    """
    pixels = np.asarray(image.resize((400, 400), Image.LANCZOS)).astype(np.float64) / 255
    lab = rgb_to_lab(pixels)
    border = np.concatenate([side.reshape(-1, 3) for side in (lab[:12], lab[-12:], lab[:, :12], lab[:, -12:])])
    offset = lab - np.median(border, axis=0)
    ground = (offset[..., 0] < 4) & (np.linalg.norm(offset[..., 1:], axis=-1) < 8)
    return lab[(np.linalg.norm(offset, axis=-1) > 8) & ~ground]


def color_distance(a: np.ndarray, b: np.ndarray) -> float:
    directions = np.random.default_rng(0).normal(size=(128, 3))
    directions /= np.linalg.norm(directions, axis=1, keepdims=True)
    q = np.linspace(0, 1, 512)
    return float(np.mean([np.abs(np.quantile(a @ d, q) - np.quantile(b @ d, q)).mean() for d in directions]))


def capture(viewer_url: str, root: str, name: str, out: Path, gpu: bool, js: str | None, timeout: float) -> dict:
    asset = ASSETS[name]
    with sync_playwright() as p:
        browser = launch(p, gpu)
        url = f"{viewer_url}/?asset={urllib.parse.quote(f'{root}/{asset}', safe=':/')}"
        viewer = Viewer(browser, url, SIZE, SIZE, timeout)
        viewer.hide_helpers()
        viewer.js(FIT, VIEW)
        if js:
            viewer.js(js)
        viewer.save(str(out / f"{name}.png"))
        browser.close()
    reference = fetch_thumbnail(root, asset)
    reference.save(out / f"{name}_rtx.png")
    ref, test = foreground(reference), foreground(Image.open(out / f"{name}.png").convert("RGB"))
    percentiles = lambda lab: [round(float(v)) for v in np.percentile(lab[:, 0], [10, 50, 90])]
    return {
        "distance": round(color_distance(ref, test), 1),
        "lightness_rtx": percentiles(ref),
        "lightness": percentiles(test),
        "warnings": len(viewer.logs) + len(viewer.errors),
    }


def write_sheet(names: list[str], out: Path) -> None:
    sheet = Image.new("RGB", (400 * len(names), 800))
    for i, name in enumerate(names):
        for row, suffix in enumerate(("_rtx", "")):
            image = Image.open(out / f"{name}{suffix}.png").convert("RGB")
            sheet.paste(image.resize((400, 400), Image.LANCZOS), (400 * i, 400 * row))
    sheet.save(out / "sheet.png")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--viewer", default="http://127.0.0.1:5173", help="URL of the running inspector")
    parser.add_argument("--root", default=CDN, help="asset root (e.g. a local mirror of the CDN)")
    parser.add_argument("--only", help="comma-separated asset names")
    parser.add_argument("--out", default="out/thumbnails")
    parser.add_argument("--gpu", action="store_true", help="render on the GPU instead of SwiftShader")
    parser.add_argument("--jobs", type=int, default=4, help="assets captured at the same time")
    parser.add_argument("--timeout", type=float, default=900, help="seconds to wait for an asset")
    parser.add_argument("--js", help="snippet run with the viewer internals as `v` before each capture")
    parser.add_argument("--json", help="write the numbers as JSON")
    parser.add_argument("--baseline", help="stored numbers to compare with")
    parser.add_argument("--tolerance", type=float, default=1.0)
    args = parser.parse_args()

    names = args.only.split(",") if args.only else list(ASSETS)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    with ProcessPoolExecutor(args.jobs) as pool:
        jobs = {
            name: pool.submit(capture, args.viewer, args.root, name, out, args.gpu, args.js, args.timeout)
            for name in names
        }
        results = {name: job.result() for name, job in jobs.items()}
    write_sheet(names, out)

    baseline = json.loads(Path(args.baseline).read_text()) if args.baseline else {}
    worse = []
    print(f"{'asset':12} {'distance':>8} {'before':>7}   lightness p10/p50/p90 (RTX)")
    for name, r in results.items():
        before = baseline.get(name, {}).get("distance")
        if before is not None and r["distance"] > before + args.tolerance:
            worse.append(name)
        levels = "/".join(map(str, r["lightness"]))
        levels_rtx = "/".join(map(str, r["lightness_rtx"]))
        print(f"{name:12} {r['distance']:8.1f} {before if before is not None else '-':>7}   {levels} ({levels_rtx})")
    print(f"{'mean':12} {np.mean([r['distance'] for r in results.values()]):8.1f}")
    if args.json:
        rows = [f"  {json.dumps(name)}: {json.dumps(r)}" for name, r in results.items()]
        Path(args.json).write_text("{\n" + ",\n".join(rows) + "\n}\n")
    if worse:
        print("worse than the baseline:", ", ".join(worse))
    return 1 if worse else 0


if __name__ == "__main__":
    sys.exit(main())
