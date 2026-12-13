"use strict";

const { name } = require("../../../app-branding.json");

const sizes = new Map([
  ["/favicon.ico", 32],
  ["/apple-touch-icon.png", 180],
  ["/icon-192.png", 192],
  ["/icon-512.png", 512],
]);

// ICO 文件目录指向一张内嵌的 32×32 PNG。
function favicon(png) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = header[7] = 32;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(header.length, 18);
  return Buffer.concat([header, png]);
}

async function version(read) {
  const result = await read("appearance-media://app-icon/version");
  return result.status === 200 ? encodeURIComponent(Buffer.from(result.body, "base64").toString()) : null;
}

async function headLinks(read) {
  const v = await version(read);
  if (!v) return "";
  return '<link rel="manifest" href="/manifest.webmanifest">'
    + `<link rel="icon" href="/favicon.ico?v=${v}" sizes="32x32">`
    + `<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=${v}">`;
}

async function serve(req, res, pathname, read) {
  const size = sizes.get(pathname);
  if (!size && pathname !== "/manifest.webmanifest") return false;
  let body;
  let type;
  if (size) {
    const result = await read(`appearance-media://app-icon/${size}.png`);
    if (result.status !== 200) return false;
    const png = Buffer.from(result.body, "base64");
    body = size === 32 ? favicon(png) : png;
    type = size === 32 ? "image/x-icon" : "image/png";
  } else {
    const v = await version(read);
    if (!v) return false;
    type = "application/manifest+json; charset=utf-8";
    body = Buffer.from(JSON.stringify({
      name, short_name: name, start_url: "/", scope: "/", display: "standalone",
      icons: [192, 512].map((n) => ({ src: `/icon-${n}.png?v=${v}`, sizes: `${n}x${n}`, type: "image/png" })),
    }));
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": body.length });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

module.exports = { headLinks, serve };
