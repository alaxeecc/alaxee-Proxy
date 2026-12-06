#!/usr/bin/env node
// Test double for CDP orchestration only. It is not a browser and never runs
// the extension. No sockets except a temporary loopback WebSocket are opened.
import net from "node:net";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { readFileSync } from "node:fs";

const fail = basename(process.argv[1]).includes("reject");
let contextPending = basename(process.argv[1]).includes("context");
const extensionPath = process.argv.find((arg) => arg.startsWith("--load-extension="))?.slice("--load-extension=".length);
const key = Buffer.from(JSON.parse(readFileSync(join(extensionPath, "manifest.json"), "utf8")).key, "base64");
const extensionId = [...createHash("sha256").update(key).digest().subarray(0, 16)]
  .flatMap((byte) => [byte >>> 4, byte & 15]).map((n) => String.fromCharCode(97 + n)).join("");
const server = net.createServer((socket) => {
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  socket.on("error", () => {});
  function reply(obj) {
    const payload = Buffer.from(JSON.stringify(obj));
    let header;
    if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
    else { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
    socket.write(Buffer.concat([header, payload]));
  }
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.subarray(0, end).toString();
      const key = /^sec-websocket-key:\s*(.+)$/im.exec(head)?.[1]?.trim();
      if (!key) { socket.destroy(); return; }
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      buffer = buffer.subarray(end + 4);
      upgraded = true;
    }
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15;
      let length = buffer[1] & 127;
      let pos = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); pos = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); pos = 10; }
      if (length > 1_000_000 || !(buffer[1] & 128)) { socket.destroy(); return; }
      if (buffer.length < pos + 4 + length) return;
      const mask = buffer.subarray(pos, pos + 4);
      const payload = Buffer.from(buffer.subarray(pos + 4, pos + 4 + length));
      for (let i = 0; i < length; i++) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(pos + 4 + length);
      if (opcode === 8) { socket.end(); return; }
      if (opcode !== 1) continue;
      const request = JSON.parse(payload.toString());
      let result = {};
      if (request.method === "Browser.getVersion") {
        result = {product:"FakeCDP/1.0"};
      } else if (request.method === "Target.getTargets") {
        result = { targetInfos: [
          { type: "service_worker", targetId: "builtin", url: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/background.js" },
          { type: "service_worker", targetId: "fake-worker", url: `chrome-extension://${extensionId}/background.js` }
        ] };
      } else if (request.method === "Target.createTarget") {
        if (request.params?.url !== `chrome-extension://${extensionId}/lab.html`) throw new Error("wrong page");
        result = { targetId: "fake-page" };
      } else if (request.method === "Target.attachToTarget") {
        result = { sessionId: "fake-session" };
      } else if (request.method === "Runtime.evaluate") {
        const expression = request.params?.expression ?? "";
        if (expression.includes("location.href") && contextPending) {
          contextPending = false;
          reply({ id: request.id, error: { message: "Cannot find default execution context" } });
          continue;
        }
        if (expression.includes("location.href")) result = { result: { value: { urlMatches: true, protocol: "chrome-extension:", readyState: "complete", core: true, proxy: true } } };
        else if (expression.includes("chrome.proxy.settings.set") && expression.includes("chrome.proxy.settings.clear") && expression.includes("globalThis.labCore")) {
          result = { result: { value: { owned: true, active: true, detectsAlteration: !fail } } };
        } else throw new Error("unexpected evaluation");
      } else throw new Error("unexpected command");
      reply({ id: request.id, result });
    }
  });
});
server.listen(0, "127.0.0.1", () => console.error(`DevTools listening on ws://127.0.0.1:${server.address().port}/devtools/browser/fake`));
