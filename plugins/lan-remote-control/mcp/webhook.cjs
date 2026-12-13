"use strict";

const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");
const dns = require("node:dns");
const https = require("node:https");
const { BlockList, isIP } = require("node:net");

function callbackError(reason) {
  return Object.assign(new Error("Webhook 回调验证失败"), { code: -32015, data: { reason } });
}
function callbackUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw callbackError("invalid_url"); }
  if (url.protocol !== "https:" || url.username || url.password || url.href.includes("#")) throw callbackError("invalid_url");
  return url.href;
}
function signingKey(secret) {
  const encoded = typeof secret === "string" && secret.startsWith("whsec_") && secret.slice(6);
  if (!encoded || !/^[A-Za-z0-9+/]{32,86}={0,2}$/.test(encoded)) throw Object.assign(new Error("签名密钥格式无效"), { code: -32602 });
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 24 || bytes.length > 64 || bytes.toString("base64") !== encoded) throw Object.assign(new Error("签名密钥格式无效"), { code: -32602 });
  return bytes;
}

const blocked = new BlockList();
for (const [address, bits] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4]]) blocked.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]]) blocked.addSubnet(address, bits, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
function publicAddress(ip) {
  if (isIP(ip) === 4) return !blocked.check(ip, "ipv4");
  return isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}
function checkedLookup(host, options, callback) {
  dns.lookup(host, { all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) return callback(callbackError("invalid_address"));
    const first = addresses[0];
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
}

async function post(sub, payload, id, signal) {
  const url = new URL(callbackUrl(sub.url));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !publicAddress(host)) throw callbackError("invalid_address");
  const body = Buffer.from(JSON.stringify(payload));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const keys = [sub.secret];
  if (sub.previousUntil > Date.now()) keys.push(sub.previousSecret);
  const signature = keys.map(key => "v1," + createHmac("sha256", signingKey(key)).update(`${id}.${timestamp}.`).update(body).digest("base64")).join(" ");
  if (body.length > 256 * 1024) throw callbackError("payload_too_large");
  const timeout = AbortSignal.timeout(10000);
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: "POST", agent: false, lookup: checkedLookup, signal: AbortSignal.any([timeout, signal]),
      headers: { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp,
        "webhook-signature": signature, "X-MCP-Subscription-Id": sub.id },
    }, res => {
      const status = res.statusCode;
      if (payload.type !== "verification" || status < 200 || status >= 300) {
        resolve({ status }); res.destroy(); return;
      }
      const chunks = [];
      let length = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        length += chunk.length;
        if (length > 4096) res.destroy(callbackError("challenge_failed"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        try { resolve({ status, challenge: JSON.parse(Buffer.concat(chunks)).challenge }); }
        catch { reject(callbackError("challenge_failed")); }
      });
    });
    request.on("error", error => reject(timeout.aborted ? callbackError("timeout") : error));
    request.end(body);
  });
}
// 仅供本地诊断，不能把底层异常或回调内容带入日志和 RPC。
function verificationFailure(error, diagnostic) {
  const code = error.code;
  const reason = error.data?.reason;
  if (reason === "timeout" || code === "ETIMEDOUT") return "timeout";
  if (reason === "invalid_address" || reason === "invalid_url") return reason;
  if (reason === "challenge_failed") return "challenge_invalid";
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code)) diagnostic.networkCode = code;
  if (error.syscall === "getaddrinfo" || code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
  if (typeof code === "string" && /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|EPROTO$)/.test(code)) return "tls";
  return code === "ABORT_ERR" ? "aborted" : "network";
}
async function verify(sub, signal, send = post, diagnostic = {}) {
  const challenge = randomBytes(32).toString("base64url");
  try {
    const result = await send(sub, { type: "verification", challenge }, `verify_${randomUUID()}`, signal);
    const echo = Buffer.from(typeof result.challenge === "string" ? result.challenge : "");
    if (result.status >= 200 && result.status < 300 && echo.length === challenge.length && timingSafeEqual(echo, Buffer.from(challenge))) return;
    if (Number.isInteger(result.status)) diagnostic.httpStatus = result.status;
    diagnostic.reason = result.status < 200 || result.status >= 300 ? "http_non_2xx" : echo.length ? "challenge_mismatch" : "challenge_invalid";
    throw callbackError("challenge_failed");
  } catch (error) {
    diagnostic.reason ??= verificationFailure(error, diagnostic);
    throw error.code === -32015 ? error : callbackError("challenge_failed");
  }
}
module.exports = { callbackUrl, signingKey, publicAddress, post, verify };
