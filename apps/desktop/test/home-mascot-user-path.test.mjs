import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("首页自定义视频只在可见且聚焦时播放，媒体损坏且无 WebGL 时回退到静态圆环", {
  skip: process.platform === "linux" && !process.env.DISPLAY,
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-home-mascot-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const src = join(root, "apps/desktop/src");
  await copyFile(join(src, "styles/chat-shell.css"), join(temp, "home.css"));
  await build({
    stdin: { resolveDir: src, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { HomeMascotLogo } from "./components/HomeMascotLogo";
      let focused = false, hidden = false, playing = false;
      document.hasFocus = () => focused;
      Object.defineProperty(document, "hidden", { get: () => hidden });
      HTMLVideoElement.prototype.play = async () => { playing = true; };
      HTMLVideoElement.prototype.pause = () => { playing = false; };
      HTMLCanvasElement.prototype.getContext = () => null;
      const root = createRoot(document.querySelector("main"));
      const render = (home) => {
        window.home = home;
        flushSync(() => root.render(<HomeMascotLogo />));
      };
      window.probe = () => {
        render({ mimeType: "video/webm", url: "demo.webm" });
        const video = document.querySelector("video");
        const states = [playing];
        for (const event of ["focus", "hide", "blur", "focus", "show", "blur", "hide", "show", "focus"]) {
          if (event === "focus" || event === "blur") {
            focused = event === "focus";
            window.dispatchEvent(new Event(event));
          } else {
            hidden = event === "hide";
            document.dispatchEvent(new Event("visibilitychange"));
          }
          states.push(playing);
        }
        const size = [video.offsetWidth, video.offsetHeight];
        const sameVideo = video === document.querySelector("video");
        const fail = (node) => {
          flushSync(() => node.dispatchEvent(new Event("error")));
          return [document.images[0].src.split("/").pop(), document.querySelector(".home-liquid-ring").disabled];
        };
        const videoFallback = fail(video);
        document.documentElement.dataset.theme = "light";
        render({ mimeType: "image/png", url: "demo.png" });
        const image = document.images[0].getAttribute("src");
        const imageFallback = fail(document.images[0]);
        return { states, size, sameVideo, autoplay: video.autoplay, videoFallback, image, imageFallback };
      };
    ` },
    bundle: true, jsx: "automatic", outfile: join(temp, "probe.js"),
    loader: { ".webp": "file" }, assetNames: "[name]",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "home-fixture",
      setup(build) {
        build.onLoad({ filter: /[/\\]app-store\.tsx?$/ }, () => ({
          contents: "export const useAppStore = select => select({ settings: { homeMediaSize: 192 } });",
        }));
        build.onLoad({ filter: /[/\\]appearance-media\.tsx?$/ }, () => ({
          contents: "export const useAppearanceMedia = () => ({ home: window.home });",
        }));
      },
    }],
  });
  await writeFile(join(temp, "index.html"),
    '<!doctype html><link rel="stylesheet" href="home.css"><main></main><script src="probe.js"></script>');
  await writeFile(join(temp, "main.cjs"), `
    const { app, BrowserWindow } = require("electron");
    const assert = require("node:assert/strict");
    const path = require("node:path");
    app.setPath("userData", path.join(__dirname, "profile"));
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      await win.loadFile(path.join(__dirname, "index.html"));
      assert.deepEqual(await win.webContents.executeJavaScript("window.probe()"), {
        states: [false, true, false, false, false, true, false, false, false, true],
        size: [192, 192], sameVideo: true, autoplay: false,
        videoFallback: ["home-mascot.webp", true], image: "demo.png", imageFallback: ["home-mascot-light.webp", true],
      });
      console.log("Mascot checks passed");
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(resolveElectronBinary(root).electronBinary,
    [join(temp, "main.cjs")], { env, timeout: 45_000 });
  assert.match(stdout, /Mascot checks passed/);
});
