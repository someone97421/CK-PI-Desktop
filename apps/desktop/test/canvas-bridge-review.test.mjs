import test from "node:test";
import assert from "node:assert/strict";
import { quickReview } from "../../../plugins/canvas-bridge/review.cjs";

const picture = data => ({ type: "image", mimeType: "image/webp", data });
const track = data => ({ type: "audio", mimeType: "audio/mpeg", data });
const result = (structuredContent, content = []) => ({ data: { structuredContent, content } });
const details = nodes => ({ content: [{ type: "text", text: JSON.stringify({ success: true,
  data: { nodes: nodes.map(node => ({ node })) } }) }] });
const pictures = ids => result({ assets: ids.map(assetId => ({ assetId, mode: "thumbnail" })) }, ids.map(picture));
const projectId = "p";

test("节点主产物优先，按输入顺序去重并保留文本、状态和缺项", async () => {
  const calls = [];
  const connection = { callTool(name, args) {
    calls.push([name, args]);
    if (name === "canvas_node_details") return details([
      { id: "t", data: { text: "正文", prompt: "不应重复" } },
      { id: "g", data: { status: "ready", lastTaskId: "task", outputAssetIds: ["b", "a"], primaryOutputAssetId: "a" } },
      { id: "x", data: { status: "failed", error: "生成失败" } },
    ]);
    return result({ assets: [{ assetId: "b", error: "文件损坏" }, { assetId: "c" }, { assetId: "a" }] },
      [picture("c"), { type: "text", text: "图片说明" }, picture("a")]);
  } };
  const out = await quickReview(connection, { projectId, nodeIds: ["g", "t", "x", "m", "g"], assetIds: ["c", "b"] });
  assert.deepEqual(calls, [
    ["canvas_node_details", { projectId, nodeIds: ["g", "t", "x", "m"], includeEdges: false }],
    ["canvas_view_images", { projectId, assetIds: ["a", "b", "c"], detail: "thumbnail" }],
  ]);
  const review = JSON.parse(out.text);
  assert.equal(review.projectId, projectId);
  assert.deepEqual(review.nodes[0].assetIds, ["a", "b"]);
  assert.equal(review.nodes[0].lastTaskId, "task");
  assert.equal(review.nodes[1].text, "正文");
  assert.equal(review.nodes[2].error, "生成失败");
  assert.ok(review.nodes[3].error);
  assert.ok(review.incomplete);
  assert.doesNotMatch(out.text, /图片说明|不应重复/);
  assert.deepEqual(review.assets.map(item => item.image), [1, undefined, 2]);
  assert.deepEqual(out.images.map(item => item.data), ["a", "c"]);
});

test("跳过无声和提取失败的视频，首个 MP3 后停止请求音频", async () => {
  const calls = [];
  const connection = { callTool(name, args) {
    calls.push([name, args.assetId, args.includeAudio]);
    if (name === "canvas_node_details") return details([{ id: "v", data: { outputMediaType: "video", outputAssetIds: ["a", "b"] } }]);
    if (name === "canvas_view_images") return result({ success: false, assets: args.assetIds.map(assetId =>
      ({ assetId, error: "当前项目中没有已就绪的该图片资产" })) });
    const id = args.assetId;
    return result({ assetId: id, hasAudio: id !== "a", audioError: id === "b" ? "失败" : undefined },
      [picture(id), ...(["c", "d"].includes(id) ? [track(`mp3-${id}`)] : [])]);
  } };
  const args = { projectId, nodeIds: ["v"], assetIds: ["c", "d"] };
  const out = await quickReview(connection, args);
  assert.deepEqual(calls.map(call => call[0]), ["canvas_node_details", "canvas_view_images", ...Array(4).fill("canvas_view_video")]);
  assert.deepEqual(calls.slice(2).map(call => call[2]), [true, true, true, false]);
  assert.deepEqual(out.audio, { mimeType: "audio/mpeg", data: "mp3-c" });
  assert.equal(JSON.parse(out.text).assets[1].audioError, "失败");
  assert.doesNotMatch(out.text, /mp3-c/);
  calls.length = 0;
  const muted = await quickReview(connection, { ...args, includeAudio: false });
  assert.equal(muted.audio, undefined);
  assert.ok(calls.slice(2).every(call => call[2] === false));
});

test("六图分批，联系表按表独立编号；旧宿主或合成失败保留单图", async () => {
  const assetIds = Array.from({ length: 9 }, (_, i) => String(i));
  const sizes = [];
  const connection = { callTool(_, args) { sizes.push(args.assetIds.length); return pictures(args.assetIds); } };
  const args = { projectId, assetIds };
  const out = await quickReview(connection, args, undefined, async group => picture(group.map(item => item.data).join("")));
  assert.deepEqual(sizes, [6, 3]);
  assert.deepEqual(out.images.map(item => item.data), ["012345", "678"]);
  const review = JSON.parse(out.text);
  assert.equal(review.incomplete, false);
  assert.deepEqual(review.assets.map(item => [item.image, item.cell]), assetIds.map((_, i) => [1 + Math.floor(i / 6), 1 + i % 6]));
  assert.equal((await quickReview(connection, args)).images.length, 9);
  const fallback = await quickReview(connection, args, undefined, async () => { throw new Error("解码失败"); });
  assert.match(fallback.text, /解码失败/);
  assert.equal(fallback.images.length, 9);
});

test("百节点分批，失败不影响后续，长正文标注截断，缺图不乱配", async () => {
  const sizes = [];
  const connection = { callTool(name, args) {
    if (name === "canvas_view_images") return result({ assets: [{ assetId: "a" }, { assetId: "b" }] }, [picture("b")]);
    sizes.push(args.nodeIds.length);
    if (sizes.length === 1) return { isError: true, content: [{ type: "text", text: "批次失败" }] };
    return details([{ id: "100", data: { text: "文".repeat(1001) } }]);
  } };
  const out = await quickReview(connection, { projectId, nodeIds: Array.from({ length: 101 }, (_, i) => String(i)), assetIds: ["a", "b"] });
  assert.deepEqual(sizes, [100, 1]);
  const review = JSON.parse(out.text);
  assert.equal(review.nodes[0].error, "批次失败");
  assert.ok(review.nodes[1].textTruncated);
  assert.ok(review.assets.every(item => item.error));
  assert.deepEqual(out.images, []);
});

test("用户取消和断开连接都立即停止后续批次", async () => {
  for (const disconnect of [true, false]) {
    const controller = new AbortController();
    const user = new AbortController();
    let calls = 0;
    const connection = { controller, callTool(_, args, signal) {
      calls++;
      assert.equal(signal, user.signal);
      (disconnect ? controller : user).abort(new Error("取消"));
      return pictures(args.assetIds);
    } };
    await assert.rejects(quickReview(connection, { projectId, assetIds: [..."abcdefg"] }, user.signal), /取消/);
    assert.equal(calls, 1);
  }
});
