import { readAppSource, readComposerSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  english,
  chinese,
  brandLogo,
  icons,
  sidebar,
  app,
  chatSurface,
  composer,
  styles,
  mascotLogo,
] = await Promise.all([
    read("../../../packages/i18n/src/locales/en/index.ts"),
    read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
    read("../src/components/BrandLogo.tsx"),
    read("../src/components/icons.tsx"),
    read("../src/components/Sidebar.tsx"),
    readAppSource(),
    read("../src/components/ChatSurface.tsx"),
    readComposerSource(),
    loadStyles(),
    read("../src/components/HomeMascotLogo.tsx"),
  ]);

test("renderer surfaces the 这是一个助手 brand instead of the Codex shell brand", () => {
  assert.match(english, /shellName:\s*"this-is-a-agent"/);
  assert.match(chinese, /shellName:\s*"这是一个助手"/);
  assert.match(english, /placeholder:\s*"Ask this-is-a-agent to help with anything"/);
  assert.match(chinese, /placeholder:\s*"让这是一个助手帮你做任何事"/);
  assert.doesNotMatch(english, /shellName:\s*"Codex"/);
  assert.doesNotMatch(chinese, /shellName:\s*"Codex"/);
  // Codex remains a supported external import source, not the app identity.
  assert.match(english, /importSourceCodex:\s*"Codex"/);
  assert.match(chinese, /importSourceCodex:\s*"Codex"/);
});

test("app chrome uses the shared brand asset without branding the composer input", async () => {
  // Renderer-sized brand marks, not the 1024px electron-builder installer icons.
  assert.match(brandLogo, /import brandLogoUrlLight from\s*"\.\.\/assets\/brand\/logo-light\.png"/);
  assert.match(brandLogo, /import brandLogoUrlDark from\s*"\.\.\/assets\/brand\/logo-dark\.png"/);
  assert.doesNotMatch(brandLogo, /\.\.\/\.\.\/build\//);
  assert.match(brandLogo, /export function BrandLogo/);
  assert.match(brandLogo, /src=\{.*brandLogoUrl/);
  assert.match(icons, /export const IconNewSession/);
  assert.doesNotMatch(icons, /IconCodexHome|IconCompose|IconPiMark|IconPiHome/);
  await access(new URL("../src/assets/brand/logo-dark.png", import.meta.url));
  assert.match(chatSurface, /<HomeMascotLogo visible=\{visible\} \/>/);
  assert.match(mascotLogo, /className="home-mascot-logo"/);
  assert.doesNotMatch(mascotLogo, /<HomeOrb\b|<GlowOrb\b/);
  assert.match(mascotLogo, /<SlotBoundary\b/);
  assert.match(mascotLogo, /slotElement\(/);
  assert.match(mascotLogo, /useAppearanceMedia\(\)\.home/);
  assert.match(mascotLogo, /homeMediaSize \?\? 256/);
  assert.match(mascotLogo, /setFailedUrl\(home\.url\)/);
  assert.doesNotMatch(mascotLogo, /<svg/);
  assert.doesNotMatch(
    mascotLogo,
    /home-mascot-groups\.png|home-mascot-orbit|Math\.random\(\)|setTimeout|backgroundPosition|onMouseEnter|onMouseLeave/,
  );
  assert.doesNotMatch(chatSurface, /<BrandLogo/);
  assert.match(styles, /\.empty-hero-icon\s*\{[\s\S]*?height:\s*100px;[\s\S]*?width:\s*100px;/);
  assert.match(
    styles,
    /\.home-mascot-logo\s*\{[\s\S]*?display:\s*block;[\s\S]*?width:\s*256px;[\s\S]*?height:\s*256px;/,
  );
  assert.doesNotMatch(styles, /@keyframes startup-orb-flow/);
  assert.doesNotMatch(styles, /@keyframes home-mascot-orbit|@keyframes home-mascot-breathe|@keyframes home-mascot-blink/);
  assert.doesNotMatch(composer, /<BrandLogo/);
  assert.doesNotMatch(composer, /composer-thread-mark/);
  assert.doesNotMatch(styles, /\.composer-thread-mark/);
  assert.doesNotMatch(styles, /\.composer-input-wrap\s*\{[^}]*\bgap:/s);
  assert.doesNotMatch(composer, /infinity-mark|∞/);
  assert.match(sidebar, /<BrandLogo\s+size=\{20\}/);
  assert.match(sidebar, /IconNewSession/);
  assert.match(app, /<IconNewSession\s+size=\{15\}/);
  assert.doesNotMatch(sidebar, /IconCompose|IconPiMark|IconPiHome/);
});

test("光球插件默认启用并自带动画样式", async () => {
  const [manifest, styles] = await Promise.all([
    read("../resources/plugins/local.glow-orb/manifest.json").then(JSON.parse),
    read("../resources/plugins/local.glow-orb/styles.js"),
  ]);
  assert.equal(manifest.id, "local.glow-orb");
  assert.equal(manifest.enabledByDefault, true);
  assert.match(styles, /@keyframes startup-orb-flow/);
});
