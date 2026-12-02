import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  applyChromeCookies,
  createChromeCookieSyncer,
  extractCookieDomain,
  toElectronCookieDetails,
} = await import("../electron/main/browser-cookie-sync.ts");
const { BrowserHost } = await import("../electron/main/browser-host.ts");
test("extractCookieDomain handles subdomains, multi-part suffixes, localhost and IPs", () => {
  assert.equal(extractCookieDomain("www.bilibili.com"), "bilibili.com");
  assert.equal(extractCookieDomain("api.passport.github.com"), "github.com");
  assert.equal(extractCookieDomain("sub.example.com.cn"), "example.com.cn");
  assert.equal(extractCookieDomain("mail.google.co.jp"), "google.co.jp");
  assert.equal(extractCookieDomain("localhost"), null);
  assert.equal(extractCookieDomain("127.0.0.1"), null);
  assert.equal(extractCookieDomain("::1"), null);
});

test("toElectronCookieDetails preserves hostOnly, __Host- and __Secure- constraints", () => {
  const nowSec = 1_700_000_000;

  const hostOnly = toElectronCookieDetails(
    {
      name: "sid",
      value: "abc",
      domain: "app.example.com",
      path: "/dashboard",
      secure: true,
      httpOnly: true,
      hostOnly: true,
      session: false,
      sameSite: "lax",
      expirationDate: nowSec + 3600,
    },
    nowSec,
  );
  assert.deepEqual(hostOnly, {
    url: "https://app.example.com/dashboard",
    name: "sid",
    value: "abc",
    path: "/dashboard",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expirationDate: nowSec + 3600,
  });

  const domainCookie = toElectronCookieDetails(
    {
      name: "SESSDATA",
      value: "xyz",
      domain: ".bilibili.com",
      path: "/",
      secure: false,
      httpOnly: true,
      hostOnly: false,
      session: true,
      sameSite: "no_restriction",
    },
    nowSec,
  );
  assert.deepEqual(domainCookie, {
    url: "https://bilibili.com/",
    name: "SESSDATA",
    value: "xyz",
    domain: ".bilibili.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "no_restriction",
  });

  const hostPrefix = toElectronCookieDetails(
    {
      name: "__Host-session",
      value: "token",
      domain: ".example.com",
      path: "/sub",
      secure: false,
      httpOnly: true,
      hostOnly: false,
      session: true,
    },
    nowSec,
  );
  assert.deepEqual(hostPrefix, {
    url: "https://example.com/",
    name: "__Host-session",
    value: "token",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "unspecified",
  });

  const expired = toElectronCookieDetails(
    {
      name: "old",
      value: "1",
      domain: "example.com",
      path: "/",
      secure: true,
      httpOnly: false,
      session: false,
      expirationDate: nowSec - 10,
    },
    nowSec,
  );
  assert.equal(expired, null);
});

test("applyChromeCookies continues when individual cookie writes fail", async () => {
  const written = [];
  const result = await applyChromeCookies(
    {
      async set(details) {
        if (details.name === "bad") throw new Error("rejected");
        written.push(details);
      },
    },
    [
      { name: "good", value: "1", domain: "example.com", path: "/", secure: true, httpOnly: true, hostOnly: true, session: true },
      { name: "bad", value: "2", domain: "example.com", path: "/", secure: true, httpOnly: false, hostOnly: true, session: true },
      { name: "", value: "3", domain: "example.com", path: "/", secure: true, httpOnly: false, hostOnly: true, session: true },
    ],
  );
  assert.deepEqual(result, { synced: 1, skipped: 2, total: 3 });
  assert.equal(written.length, 1);
  assert.equal(written[0].name, "good");
});

test("createChromeCookieSyncer caches auto-sync, deduplicates calls, and forces manual refresh", async () => {
  const calls = [];
  const written = [];
  let clock = 10_000;
  const syncer = createChromeCookieSyncer({
    getCookieStore: () => ({
      async set(details) {
        written.push(details);
      },
    }),
    now: () => clock,
    ttlMs: 60_000,
    async fetchCookies(input) {
      calls.push(input);
      return {
        browser: "chrome",
        name: "Chrome",
        cookies: [
          { name: "auth", value: "v1", domain: ".example.com", path: "/", secure: true, httpOnly: true, hostOnly: false, session: true },
        ],
      };
    },
  });

  const first = await syncer.syncForUrl("https://www.example.com/home");
  assert.equal(first.ok, true);
  assert.equal(first.synced, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].autoStart, false);
  assert.equal(calls[0].domain, "example.com");

  const second = await syncer.syncForUrl("https://app.example.com/settings");
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(calls.length, 1);

  const forced = await syncer.syncForUrl("https://app.example.com/settings", { force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.synced, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].autoStart, true);

  clock += 61_000;
  const all = await syncer.syncAll();
  assert.equal(all.ok, true);
  assert.equal(all.scope, "all");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, undefined);
  assert.equal(calls[2].domain, undefined);
  assert.equal(calls[2].autoStart, true);
  assert.equal(written.length, 3);
});

test("BrowserHost auto-syncs cookies before HTTP navigation and reloads on manual site sync", async () => {
  const events = [];
  const host = new BrowserHost({
    createPane: (onState) => ({
      url: "",
      setWindow() {},
      setBounds() {},
      setVisible() {},
      dispose() {},
      invalidateNavigation() {},
      openExternal() {},
      getState() {
        return this.url
          ? { url: this.url, title: "Example", isLoading: false, canGoBack: false, canGoForward: false }
          : null;
      },
      getWebContents() {
        return this.url ? { getURL: () => this.url } : null;
      },
      action(kind) {
        events.push(`action:${kind}`);
      },
      async navigateAndWait(target) {
        events.push(`navigate:${target}`);
        this.url = target.startsWith("http") ? target : `http://${target}/`;
        const state = { url: this.url, title: "Example", isLoading: false, canGoBack: false, canGoForward: false };
        onState(state);
        return state;
      },
    }),
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState: () => {},
    async syncCookies(input) {
      events.push(`sync:${input.scope}:${input.force}:${input.url ?? ""}`);
      return { ok: true, scope: input.scope ?? "site", synced: 3, skipped: 0, total: 3 };
    },
  });

  await host.navigate({ url: "https://example.com/app" }, "s1");
  assert.deepEqual(events, [
    "sync:site:false:https://example.com/app",
    "navigate:https://example.com/app",
  ]);

  const manual = await host.syncCookies({ scope: "site" }, "s1");
  assert.equal(manual.ok, true);
  assert.deepEqual(events.slice(2), [
    "sync:site:true:https://example.com/app",
    "action:reload",
  ]);
});
