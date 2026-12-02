import assert from "node:assert/strict";
import fs from "node:fs/promises";

class MockWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.sent = [];
    this.closeCalls = 0;
    this.onSend = null;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type, listener, options = {}) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push({ listener, once: Boolean(options?.once) });
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    const next = listeners.filter((entry) => entry.listener !== listener);
    if (next.length) this.listeners.set(type, next);
    else this.listeners.delete(type);
  }

  emit(type, event = {}) {
    for (const entry of [...(this.listeners.get(type) ?? [])]) {
      if (entry.once) this.removeEventListener(type, entry.listener);
      entry.listener(event);
    }
  }

  send(payload) {
    const message = JSON.parse(payload);
    this.sent.push(message);
    this.onSend?.(message);
  }

  close() {
    this.closeCalls += 1;
    this.emit("close");
  }
}

const originalWebSocket = globalThis.WebSocket;
globalThis.WebSocket = MockWebSocket;

try {
  const { connectBrowserDiscovery } = await import("../assets/cdp-browser-session.mjs");
  const port = 9335;
  let ownerChecked = false;
  const verifyOwner = async () => { ownerChecked = true; };

  const targetChanges = [];
  const connecting = connectBrowserDiscovery(port, "browser-test", (targetInfo) => targetChanges.push(targetInfo), verifyOwner);
  for (let attempt = 0; attempt < 5 && MockWebSocket.instances.length < 1; attempt += 1) {
    await Promise.resolve();
  }
  const browserSocket = MockWebSocket.instances.at(-1);
  assert.equal(browserSocket.url, "ws://127.0.0.1:9335/devtools/browser/browser-test");
  browserSocket.onSend = (message) => {
    assert.ok(ownerChecked, "Verify the connected socket owner before sending any CDP commands.");
    queueMicrotask(() => browserSocket.emit("message", {
      data: JSON.stringify({ id: message.id, sessionId: message.sessionId, result:
        message.method === "Target.attachToTarget" ? { sessionId: "session-1" } : {} }),
    }));
  };
  browserSocket.emit("open");
  const browserSession = await connecting;

  assert.deepEqual(
    browserSocket.sent.map(({ method }) => method),
    ["Target.setDiscoverTargets"],
    "Browser discovery must not enable renderer-only Runtime or Page domains.",
  );
  assert.deepEqual(browserSocket.sent[0].params, { discover: true });

  const pageTarget = { targetId: "page-new", type: "page", url: "app://codex" };
  browserSocket.emit("message", {
    data: JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: pageTarget } }),
  });
  const updatedPageTarget = { ...pageTarget, title: "Codex" };
  browserSocket.emit("message", {
    data: JSON.stringify({ method: "Target.targetInfoChanged", params: { targetInfo: updatedPageTarget } }),
  });
  browserSocket.emit("message", {
    data: JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: pageTarget.targetId } }),
  });
  assert.deepEqual(targetChanges, [pageTarget, updatedPageTarget, null],
    "Page target lifecycle events must wake target discovery immediately.");

  const page = await browserSession.attach({ id: "page-new" });
  await page.send("Page.getFrameTree");
  assert.deepEqual(browserSocket.sent.slice(-3).map(({ method, sessionId }) => [method, sessionId]), [
    ["Runtime.enable", "session-1"], ["Page.enable", "session-1"], ["Page.getFrameTree", "session-1"],
  ]);
  assert.equal(MockWebSocket.instances.length, 1);
  browserSocket.emit("close");
  await assert.rejects(page.send("Page.getFrameTree"), /closed/);
  assert.equal(MockWebSocket.instances.length, 1);
  browserSession.close();
  assert.equal(browserSession.listeners.size, 0,
    "Browser discovery cleanup must release target event listeners.");
  assert.equal(browserSocket.closeCalls, 1,
    "Browser discovery cleanup must close its WebSocket exactly once.");

  const socketCountBeforeRejection = MockWebSocket.instances.length;
  const rejectedConnecting = connectBrowserDiscovery(port, "browser-test", () => {}, verifyOwner);
  for (let attempt = 0;
    attempt < 5 && MockWebSocket.instances.length === socketCountBeforeRejection;
    attempt += 1) await Promise.resolve();
  const rejectedSocket = MockWebSocket.instances.at(-1);
  rejectedSocket.onSend = (message) => {
    queueMicrotask(() => rejectedSocket.emit("message", {
      data: JSON.stringify({
        id: message.id,
        error: { code: -32601, message: "Method not found" },
      }),
    }));
  };
  rejectedSocket.emit("open");
  const pollingSession = await rejectedConnecting;
  assert.equal(pollingSession.ws, rejectedSocket, "Polling retains the original verified browser socket.");
  pollingSession.close();

  const denied = connectBrowserDiscovery(port, "browser-test", () => {}, () => { throw new Error("Unknown owner"); });
  const unverifiedSocket = MockWebSocket.instances.at(-1);
  unverifiedSocket.emit("open");
  await assert.rejects(denied, /Unknown owner/);
  assert.equal(unverifiedSocket.sent.length, 0);
  assert.equal(unverifiedSocket.closeCalls, 1);

  for (const platform of ["macos", "linux"]) {
    const source = await fs.readFile(new URL(`../../${platform}/scripts/injector.mjs`, import.meta.url), "utf8");
    assert.match(source, /while \(!stopping && !browserDiscovery.closed\)/);
    assert.match(source, /browserDiscovery\.listTargets\(isExpectedRendererUrl\)/);
    assert.match(source, /browserDiscovery\.attach\(target\)/);
  }
} finally {
  globalThis.WebSocket = originalWebSocket;
}

console.log("PASS: macOS browser target discovery is event-driven, domain-safe, and cleanly released.");
