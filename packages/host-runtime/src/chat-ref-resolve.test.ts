import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";

const getWorkspaceFileListing = vi.hoisted(() => vi.fn());

vi.mock("./fs-index.js", () => ({ getWorkspaceFileListing }));

import { resolveChatFileRef } from "./chat-ref-resolve.js";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("does not resolve a shorthand from an incomplete workspace listing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-ref-incomplete-listing-"));
  roots.push(root);
  const scratch = await mkdtemp(join(tmpdir(), "pi-chat-ref-incomplete-listing-scratch-"));
  roots.push(scratch);
  const candidate = "shallow/report.md";
  await mkdir(dirname(join(root, candidate)), { recursive: true });
  await writeFile(join(root, candidate), "report");
  await mkdir(dirname(join(scratch, candidate)), { recursive: true });
  await writeFile(join(scratch, candidate), "scratch report");
  getWorkspaceFileListing.mockResolvedValue({
    entries: [{ path: candidate, kind: "file" }],
    complete: false,
  });

  await expect(resolveChatFileRef("report.md", {
    project: [{ path: root, name: "project", primary: true }],
    scratch,
  })).resolves.toBeNull();
});

it("~scratch 只解析本会话内的精确路径，不被项目或同名后缀抢占", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-scratch-"));
  roots.push(root);
  const scratch = join(root, "session");
  const file = "目录/新 文件.ts";
  for (const dir of [root, scratch]) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), dir);
  }
  const scope = { project: [{ path: root, name: "project", primary: true }], scratch };
  await expect(resolveChatFileRef(`~scratch/${file}:42:3`, scope)).resolves.toMatchObject({
    root: "scratch", absolutePath: join(scratch, file), sessionScratch: true,
  });
  await expect(resolveChatFileRef(file, scope)).resolves.toMatchObject({ root: "workspace" });
  await expect(resolveChatFileRef(`~scratch/${file}`, { project: scope.project })).resolves.toBeNull();
  for (const invalid of ["新 文件.ts", `../${file}`, `/${file}`, "C:/file.ts"]) {
    await expect(resolveChatFileRef(`~scratch/${invalid}`, scope)).resolves.toBeNull();
  }
});
