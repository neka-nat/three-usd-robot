"""Drive a demo viewer headlessly (shared by the capture scripts of this folder).

Works against `examples/vite-usd-inspector` and `examples/vite-webgpu-viewer`,
which expose their internals as `window.__usdViewer`.
"""

from __future__ import annotations

import base64
import io
import os
import time

from PIL import Image

SOFTWARE_GL = [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--ignore-gpu-blocklist",
    "--enable-unsafe-swiftshader",
]
GPU_GL = ["--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl-egl"]
# Selects the NVIDIA GPU on hybrid laptops; ignored elsewhere.
GPU_ENV = {
    "__NV_PRIME_RENDER_OFFLOAD": "1",
    "__GLX_VENDOR_LIBRARY_NAME": "nvidia",
    "__EGL_VENDOR_LIBRARY_FILENAMES": "/usr/share/glvnd/egl_vendor.d/10_nvidia.json",
}


def launch(playwright, gpu: bool = False):
    """Headless Chromium on software GL, or on the machine's GPU."""
    if not gpu:
        return playwright.chromium.launch(headless=True, args=SOFTWARE_GL)
    env = {**os.environ, **(GPU_ENV if os.path.exists(GPU_ENV["__EGL_VENDOR_LIBRARY_FILENAMES"]) else {})}
    # The full Chromium: the default headless shell has no GPU support.
    return playwright.chromium.launch(headless=True, channel="chromium", args=GPU_GL, env=env)


class Viewer:
    """One demo page showing one asset."""

    def __init__(self, browser, url: str, width: int, height: int, timeout: float = 300):
        self.errors: list[str] = []
        self.logs: list[str] = []
        self.page = browser.new_page(viewport={"width": width, "height": height})
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.page.on("console", self._log)
        self.page.goto(url, wait_until="domcontentloaded")
        self._wait(timeout)
        self.js("v.renderer.setAnimationLoop(null)")

    def _log(self, message) -> None:
        if message.type in ("warning", "error") and "GL Driver" not in message.text:
            self.logs.append(message.text)

    def _wait(self, timeout: float) -> None:
        """Wait for the asset and its images: a picture without them would mislead."""
        deadline = time.time() + timeout
        while not (text := self.status) or "loading" in text or "fetching" in text:
            if time.time() > deadline:
                raise TimeoutError(f"{self.page.url} was not ready within {timeout:.0f} s")
            time.sleep(0.25)
        if "failed" in text:
            raise RuntimeError(f"{self.page.url}: {text}")
        ready = self.page.evaluate(
            "(ms) => Promise.race([window.__usdViewer.robot.texturesReady.then(() => true),"
            " new Promise((resolve) => setTimeout(resolve, ms, false))])",
            max(deadline - time.time(), 1) * 1000,
        )
        if not ready:
            raise TimeoutError(f"The images of {self.page.url} took longer than {timeout:.0f} s")

    @property
    def status(self) -> str:
        return self.page.evaluate("document.getElementById('status')?.textContent || ''")

    def js(self, source: str, argument=None):
        """Run statements with the viewer internals as `v` and `argument` as `a`."""
        return self.page.evaluate(
            "([src, a]) => (new Function('v', 'a', src))(window.__usdViewer, a)", [source, argument]
        )

    def hide_helpers(self) -> None:
        """Hide the grid, the joint axes and the TCP gizmo."""
        self.js(
            "if (v.robot) v.robot.showJointAxes = false;"
            "if (v.tcpHandle) { v.tcpControls.detach(); v.tcpHandle.visible = false; }"
            "v.scene.traverse((o) => { if (o.type === 'GridHelper') o.visible = false; })"
        )

    def image(self) -> Image.Image:
        """Draw one frame and read it back.

        On WebGL the pixels come from `readPixels`, not `toDataURL`: the latter
        copies the canvas without waiting for the GPU, and a frame that still
        compiles shaders comes back black or half drawn.
        """
        frame = self.js(
            """
            v.renderOnce(); // compiles what is new; this frame can come back black
            v.renderOnce();
            const gl = v.renderer.getContext();
            if (!gl.readPixels) return v.renderer.domElement.toDataURL("image/png");
            if (gl.isContextLost()) throw new Error("WebGL context lost (out of GPU memory?)");
            const [width, height] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
            const pixels = new Uint8Array(width * height * 4);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            let text = "";
            for (let i = 0; i < pixels.length; i += 0x8000) {
              text += String.fromCharCode.apply(null, pixels.subarray(i, i + 0x8000));
            }
            return { size: [width, height], pixels: btoa(text) };
            """
        )
        if isinstance(frame, str):
            return Image.open(io.BytesIO(base64.b64decode(frame.split(",", 1)[1]))).convert("RGB")
        rows = Image.frombytes("RGBA", tuple(frame["size"]), base64.b64decode(frame["pixels"]))
        return rows.transpose(Image.Transpose.FLIP_TOP_BOTTOM).convert("RGB")

    def save(self, path: str) -> None:
        self.image().save(path)
