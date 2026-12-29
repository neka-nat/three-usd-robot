# Reference comparison harness (M32, M39)

Tools to measure how far a three-usd-robot render is from an Isaac Sim (RTX)
render of the same stage, and to calibrate light units against it instead of
guessing. Four scripts and five calibration stages:

| piece | what it does |
| --- | --- |
| `thumbnails.py` | Captures eight official assets as NVIDIA's RTX thumbnails show them and scores the colors against those thumbnails. Needs no Isaac Sim; run it after any change to materials or lights. |
| `isaac_capture.py` | Renders a USD stage in Isaac Sim from a given camera to PNG (standalone `SimulationApp`; run with Isaac's `python.sh`). |
| `capture_demo.py` | Captures one deterministic frame of a demo (`vite-usd-inspector` / `vite-webgpu-viewer`) from the same camera, headless (Playwright; software GL is fine, `--gpu` uses the graphics card). |
| `compare.py` | SSIM, mean ΔE76 and per-region linear-luminance ratios between the two images, plus a side-by-side diff strip. |
| `examples/vite-usd-inspector/public/calibration/*.usda` | One light per stage (distant 3000, rect 15000, sphere 30000 at r 0.5 and r 0.05, dome 1000 — the Kit creation defaults) over a 50 % gray floor and ball, with a fixed `MeasureCam`. |

## Against the official thumbnails

NVIDIA ships an RTX thumbnail beside most of its assets, which makes a reference
without an Isaac Sim installation:

```sh
cd examples/vite-usd-inspector && npm run dev      # in one terminal
python3 scripts/reference/thumbnails.py --gpu --baseline scripts/reference/thumbnails.json
```

Every run fetches the eight assets anew: 1.3 GB, of which the air compressor takes
0.9. `--only` picks some of them, and `--root` points to a mirror.

The cameras do not match to the pixel, so the score compares colors, not pixels:
the distance between the CIELAB values of the two objects, taken as clouds of
points (0 = the same colors in the same amounts, in the unit of ΔE76). It is the
library with the demo's light that is measured. `out/thumbnails/sheet.png` puts
the pairs side by side; look at it before trusting a number.

`thumbnails.json` holds the scores of this version (three r188):

| asset | distance | | asset | distance |
| --- | ---: | --- | --- | ---: |
| Pallet stacker | 5.9 | | Switchgear | 2.8 |
| Roller conveyor | 3.2 | | FANUC CRX-10iA/L | 4.5 |
| Air compressor | 3.5 | | UR10e | 4.4 |
| Machine guard | 8.8 | | KUKA KR210 | 3.5 |

The mean is 4.6. Under the first light of M39, with textures but the former studio
box and the ACES curve, it was 6.5. The guard stands out because most of it is
wire thinner than a pixel. `--baseline` fails when an asset gets worse by more than
`--tolerance` (1); write new scores with `--json` when a change is meant to move
them.

## Protocol for one light at a time

1. **Reference**: render each calibration stage in Isaac Sim.

   ```sh
   ./python.sh scripts/reference/isaac_capture.py \
     --usd $REPO/examples/vite-usd-inspector/public/calibration/rect_15000.usda \
     --out out/rect_15000_isaac.png --tonemap Aces
   ```

   The default camera is the stage's `MeasureCam` pose (eye `-2.45,-2.45,2.25`,
   target `0,0,0.25`, Z-up stage units). Use `--tonemap Linear` for
   measurement-friendly output and keep the same choice on both sides.

2. **Test**: start the inspector (`cd examples/vite-usd-inspector && npm run
   dev`) and capture the same stage from the same camera. The demo is Y-up:
   a Z-up stage point `(x, y, z)` becomes `(x, z, -y)`.

   ```sh
   python3 scripts/reference/capture_demo.py \
     "http://127.0.0.1:5173/?asset=/calibration/rect_15000.usda&reflections=0" out/rect_15000_three.png \
     --eye=-2.45,2.25,2.45 --target=0,0.25,0 --ao 0 --exposure 1
   ```

   `--exposure 1` and `--env` pin the viewer's heuristics so the numbers
   reflect the library's calibration (`lightIntensityScale`, emitter model)
   rather than the demo's exposure guess, and `reflections=0` leaves out the
   light that bounces off the scene. The demo's tone curve, `"RTX"`, is the
   counterpart of `--tonemap Aces`; for `Linear`, add
   `--js "v.renderer.toneMapping = 0"`.

3. **Compare**:

   ```sh
   python3 scripts/reference/compare.py out/rect_15000_isaac.png out/rect_15000_three.png \
     --region floor=0.1,0.7,0.3,0.2 --region ball=0.47,0.45,0.08,0.1 --out out/rect_15000_diff.png
   ```

   `exposure_factor` per region is `ref / test` in linear luminance: the
   multiplier that would bring the three render onto the Isaac level (through
   the same tone curve — exact for Linear/Clamp, approximate under ACES).
   Repeat per light type; a factor that differs between types means the
   per-emitter conversion (`lightEmitterModel`, docs/lighting.md) needs
   adjusting, a common factor means the global scale / exposure does.

## What the numbers mean

- **SSIM** compares structure, so it only says something when both renders
  share the camera.
- **ΔE76** is the mean perceptual distance; under 2.3 is a just-noticeable
  difference, 5–10 is "same picture, different grade".
- **Region luminance ratios** are the actionable output, and set the demos'
  exposure.

NVIDIA's thumbnail of the Simple Room makes a same-camera pair for the light of an
interior. Its camera, worked out from the corners of the room (Y-up):

```sh
ROOM=https://omniverse-content-production.s3-us-west-2.amazonaws.com/Assets/Isaac/6.3/Isaac/Environments/Simple_Room
python3 scripts/reference/capture_demo.py "http://127.0.0.1:5173/?asset=$ROOM/simple_room.usd" out/room.png \
  --gpu --size 512x512 --eye=4.183,1.567,-2.151 --target=0.289,0.964,-1.463 \
  --js "v.camera.fov = 80.5; v.camera.updateProjectionMatrix()"
curl -o out/room_rtx.png $ROOM/.thumbs/256x256/simple_room.usd.png
```

Over floor, table, wall, ceiling and wood panel the luminance averages 0.99 of
NVIDIA's (geometric mean) in the inspector, with its probes at exposure 1. The
WebGPU example has no probes and dims the dome of an interior instead
(`INTERIOR_DOME_FRACTION`); there it is 1.04 at its exposure for photometric stages
(`PHOTOMETRIC_EXPOSURE`, 0.8). SSIM stays at 0.68 and ΔE76 at 11.4, as the thumbnail
shows an outdoor picture behind the window, and sunlight from it on the floor,
which the stage does not author.

## Limits

- `isaac_capture.py` targets Isaac Sim 4.5 / 5.x APIs and is not run in CI;
  the tone-mapping operator index table follows NVIDIA's kit sample (Isaac's
  own docs list ACES at a different index — confirm in the Render Settings
  panel once).
- The dome path of `applyUsdEnvironment` (`×0.001`, `intensityScale`) and the
  two constants above are the knobs these measurements should set; the library
  keeps the UsdLux formula itself (`intensity × 2^exposure × scale`).
