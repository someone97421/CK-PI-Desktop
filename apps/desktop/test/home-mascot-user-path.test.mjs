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

test("首页媒体播放、插件动画切换、指针坐标及异常回退", {
  skip: process.platform === "linux" && !process.env.DISPLAY,
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-home-mascot-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const src = join(root, "apps/desktop/src");
  await copyFile(join(src, "styles/chat-shell.css"), join(temp, "home.css"));
  await copyFile(join(src, "styles/chrome.css"), join(temp, "chrome.css"));
  await build({
    stdin: { resolveDir: src, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { HomeMascotLogo } from "./components/HomeMascotLogo";
      import { StartupSplash } from "./components/StartupSplash";
      import { onLoad } from "../resources/plugins/local.glow-orb/renderer.js";
      import { slotRegistry } from "./plugins/renderer-slots/registry";
      import { injectPluginStyle } from "./plugins/renderer-slots/style-injection";
      const motion = Object.assign(new EventTarget(), { matches: false });
      window.matchMedia = () => motion;
      const orb = { id: "local.glow-orb", scope: { mode: "global", projects: [] }, status: "ready", enabled: true };
      window.plugins = [orb];
      let unregister;
      const loadOrb = () => onLoad({
        slots: { register(entry) {
          if (entry.slot !== "homeMascot" || entry.id !== "orb") throw new Error("光球插槽不匹配");
          unregister = slotRegistry.register(orb.id, entry, []);
          return unregister;
        } },
        ui: { injectStyle: css => injectPluginStyle(orb.id, css) },
      });
      let focused = false, hidden = false, playing = false;
      document.hasFocus = () => focused;
      Object.defineProperty(document, "hidden", { get: () => hidden });
      HTMLVideoElement.prototype.play = async () => { playing = true; };
      HTMLVideoElement.prototype.pause = () => { playing = false; };
      const root = createRoot(document.querySelector("main"));
      const render = (home) => {
        window.home = home;
        flushSync(() => root.render(<HomeMascotLogo />));
      };
      const hasOrb = () => !!document.querySelector(".home-mascot-logo .home-orb[aria-label] .startup-orb-light") && !document.querySelector("#orbit");
      window.probe = async () => {
        await loadOrb();
        render(null);
        const defaultOrb = hasOrb();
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
          return hasOrb();
        };
        const videoFallback = fail(video);
        document.documentElement.dataset.theme = "light";
        render({ mimeType: "image/png", url: "demo.png" });
        const image = document.images[0].getAttribute("src");
        const imageFallback = fail(document.images[0]);
        const field = document.querySelector(".startup-orb-field");
        const rect = field.getBoundingClientRect();
        window.dispatchEvent(new PointerEvent("pointermove", { clientX: rect.right + 50, clientY: rect.top + rect.height / 2 }));
        const gaze = field.style.getPropertyValue("--gaze-x");
        const orbWidth = Math.round(field.querySelector(".startup-orb-body").getBoundingClientRect().width);
        return { defaultOrb, gaze, orbWidth, states, size, sameVideo, autoplay: video.autoplay, videoFallback, image, imageFallback };
      };
      window.pluginProbe = async () => {
        let props, renders = 0, unusedLoads = 0;
        const register = (component) => slotRegistry.register("demo", { slot: "homeMascot", id: "orbit", component }, []);
        const unused = slotRegistry.register("other", { slot: "homeMascot", id: "orbit", load: async () => {
          unusedLoads++;
          return () => null;
        } }, []);
        const dispose = register((input) => {
          props = input;
          renders++;
          return <canvas id="orbit" />;
        });
        const select = (source, visible = true) => {
          window.source = source;
          flushSync(() => root.render(<HomeMascotLogo visible={visible} />));
        };
        window.home = { mimeType: "image/png", url: "saved.png" };
        select(undefined);
        const saved = document.images[0].getAttribute("src");
        select("demo:orbit");
        const canvas = document.querySelector("#orbit");
        const rect = canvas.getBoundingClientRect();
        const initial = [props.size, props.theme, props.active, rect.width, rect.height, props.getPointer()];
        const before = renders;
        const point = (x, y) => {
          window.dispatchEvent(new PointerEvent("pointermove", { clientX: rect.left + x, clientY: rect.top + y }));
          const p = props.getPointer();
          return [p.x, p.y, p.inside, p.clientX === rect.left + x, p.clientY === rect.top + y];
        };
        const points = [point(16, 64), point(250, 48)];
        document.documentElement.dispatchEvent(new PointerEvent("pointerleave"));
        const cleared = props.getPointer() === null && before === renders;
        select("demo:orbit", false);
        const paused = [props.visible, props.active];
        select("demo:orbit");
        motion.matches = true;
        flushSync(() => motion.dispatchEvent(new Event("change")));
        const reduced = [props.reducedMotion, props.active];
        flushSync(() => dispose());
        const unloaded = hasOrb();
        let broken;
        flushSync(() => { broken = register(() => { throw new Error("demo"); }); });
        const fallback = hasOrb();
        flushSync(() => { broken(); register(() => <canvas id="orbit" />); });
        const recovered = !!document.querySelector("#orbit");
        select("builtin");
        const builtin = hasOrb() && document.querySelector(".startup-orb-field").dataset.paused === "true";
        select("media");
        const restored = document.images[0].getAttribute("src");
        await Promise.resolve();
        unused();
        return { saved, initial, points, cleared, paused, reduced, unloaded, fallback, recovered, builtin, restored, unusedLoads };
      };
      window.toggleProbe = () => {
        const empty = () => !document.querySelector(".home-mascot-logo");
        const splash = (icon) => {
          window.icon = icon;
          flushSync(() => root.render(<StartupSplash />));
          return !!document.querySelector(".startup-splash .startup-orb-light");
        };
        const splashOrb = splash(null);
        const customIcon = !splash({ url: "icon.png" }) && document.images[0].getAttribute("src") === "icon.png";
        window.plugins = [{ ...orb, enabled: false }];
        const splashOff = !splash(null);
        const media = { mimeType: "image/png", url: "custom.png" };
        window.source = "builtin";
        render(media);
        const disabledMedia = document.images[0].getAttribute("src");
        flushSync(() => document.images[0].dispatchEvent(new Event("error")));
        const failedEmpty = empty();
        window.source = undefined;
        render(null);
        const disabledEmpty = empty();
        window.source = "demo:orbit";
        render(null);
        const thirdParty = !!document.querySelector("#orbit");
        window.plugins = [orb];
        window.source = "builtin";
        render(null);
        const enabled = hasOrb();
        const controls = { speed: 2, spread: 150, mainHue: 40, pinkHue: -60, purpleHue: 90, blueHue: 150 };
        window.plugins = [{ ...orb, settings: Object.entries(controls).map(([key, value]) => ({ key, value })) }];
        render(null);
        const button = document.querySelector(".home-orb");
        const values = [button.style.getPropertyValue("--orb-speed"), button.style.getPropertyValue("--orb-inset"),
          ...Array.from(button.querySelectorAll(".startup-orb-light"), node => node.style.getPropertyValue("--orb-hue"))];
        flushSync(() => unregister());
        const unloadedEmpty = empty();
        render({ ...media, url: "other.png" });
        const unloadedMedia = document.images[0].getAttribute("src");
        return { splashOrb, customIcon, splashOff, disabledMedia, failedEmpty, disabledEmpty, thirdParty, enabled, values, unloadedEmpty, unloadedMedia };
      };
    ` },
    bundle: true, jsx: "automatic", outfile: join(temp, "probe.js"),
    nodePaths: [join(src, "../node_modules")],
    alias: { "@pi-desktop/plugin-sdk": join(root, "packages/plugin-sdk/src/index.ts") },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "home-fixture",
      setup(build) {
        build.onLoad({ filter: /[/\\]app-store\.tsx?$/ }, () => ({
          contents: "export const useAppStore = select => select({ plugins: window.plugins, settings: { homeMediaSize: 192, homeMascotSource: window.source } });",
        }));
        build.onLoad({ filter: /[/\\]appearance-media\.tsx?$/ }, () => ({
          contents: "export const useAppearanceMedia = () => ({ home: window.home, icon: window.icon });",
        }));
      },
    }],
  });
  await writeFile(join(temp, "index.html"),
    '<!doctype html><link rel="stylesheet" href="chrome.css"><link rel="stylesheet" href="home.css"><main></main><script src="probe.js"></script>');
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
        defaultOrb: true, gaze: "11px", orbWidth: 146,
        videoFallback: true, image: "demo.png", imageFallback: true,
      });
      assert.deepEqual(await win.webContents.executeJavaScript("window.pluginProbe()"), {
        saved: "saved.png", initial: [192, "light", true, 192, 192, null],
        points: [[16, 64, true, true, true], [250, 48, false, true, true]], cleared: true,
        paused: [false, false], reduced: [true, false], unloaded: true, fallback: true,
        recovered: true, builtin: true, restored: "saved.png", unusedLoads: 0,
      });
      assert.deepEqual(await win.webContents.executeJavaScript("window.toggleProbe()"), {
        splashOrb: true, customIcon: true, splashOff: true, disabledMedia: "custom.png",
        failedEmpty: true, disabledEmpty: true, thirdParty: true, enabled: true,
        values: ["2", "-11px", "40deg", "-60deg", "90deg", "150deg"],
        unloadedEmpty: true, unloadedMedia: "other.png",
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
