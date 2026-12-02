import http from "node:http";
import { fileURLToPath } from "node:url";

export const browserIdPattern = /^[A-Za-z0-9._-]{1,200}$/;

export async function readBrowserId(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid CDP port");
  const body = await new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/json/version", agent: false }, (response) => {
      const chunks = [];
      let length = 0;
      response.on("error", reject);
      response.on("data", (chunk) => {
        length += chunk.length;
        if (length > 256 * 1024) request.destroy(new Error("CDP version response too large"));
        else chunks.push(chunk);
      });
      response.on("end", () => {
        if (response.statusCode !== 200) reject(new Error("CDP version unavailable"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    const timer = setTimeout(() => request.destroy(new Error("CDP version request timed out")), 2000);
    request.on("error", reject);
    request.on("close", () => clearTimeout(timer));
  });
  const endpoint = new URL(JSON.parse(body).webSocketDebuggerUrl);
  const match = /^\/devtools\/browser\/([A-Za-z0-9._-]{1,200})$/.exec(endpoint.pathname);
  if (!match || endpoint.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
      || Number(endpoint.port) !== port || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) {
    throw new Error("Invalid loopback browser endpoint");
  }
  return match[1];
}

// Route target discovery, attachment and every page command through the same socket.
// The listener can disappear or move, but an established socket cannot change peers.
export class BrowserSession {
  constructor(socket) {
    this.ws = socket;
    this.closed = false;
    this.nextId = 1;
    this.pending = new Map();
    this.pages = new Map();
    this.listeners = new Map();
    socket.addEventListener("message", ({ data }) => this.onMessage(data));
    socket.addEventListener("close", () => this.close());
    socket.addEventListener("error", () => this.close());
  }

  onMessage(data) {
    let message;
    try { message = JSON.parse(String(data)); } catch { this.close(); return; }
    if (message?.id) {
      const waiter = this.pending.get(message.id);
      if (!waiter || waiter.sessionId !== message.sessionId) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        const error = new Error(message.error.message);
        error.cdpCode = message.error.code;
        waiter.reject(error);
      } else waiter.resolve(message.result);
      return;
    }
    if (message?.method === "Target.detachedFromTarget") this.releasePage(message.params?.sessionId);
    const listeners = message?.sessionId ? this.pages.get(message.sessionId)?.listeners : this.listeners;
    for (const callback of listeners?.get(message?.method) ?? []) callback(message.params ?? {});
  }

  on(event, callback) {
    const callbacks = this.listeners.get(event) ?? [];
    callbacks.push(callback);
    this.listeners.set(event, callbacks);
  }

  send(method, params = {}, timeoutMs = 10000, sessionId) {
    if (this.closed) return Promise.reject(new Error("CDP browser closed"));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, sessionId });
      try { this.ws.send(JSON.stringify({ id, method, params, sessionId })); }
      catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async listTargets(acceptUrl) {
    const { targetInfos } = await this.send("Target.getTargets");
    return targetInfos.filter((target) => target.type === "page" && browserIdPattern.test(target.targetId)
      && typeof target.targetId === "string" && acceptUrl(target.url))
      .map(({ targetId }) => ({ id: targetId }));
  }

  async attach(target) {
    const { sessionId } = await this.send("Target.attachToTarget", { targetId: target.id, flatten: true });
    if (typeof sessionId !== "string" || !browserIdPattern.test(sessionId)) throw new Error("Invalid CDP session ID");
    const page = new PageSession(this, sessionId, target);
    this.pages.set(sessionId, page);
    try {
      await page.send("Runtime.enable");
      await page.send("Page.enable");
      return page;
    } catch (error) {
      page.close();
      throw error;
    }
  }

  releasePage(id) {
    const page = this.pages.get(id);
    if (page) {
      page.closed = true;
      page.listeners.clear();
      this.pages.delete(id);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("CDP browser closed"));
    }
    this.pending.clear();
    this.listeners.clear();
    for (const id of this.pages.keys()) this.releasePage(id);
    try { this.ws.close(); } catch {}
  }
}

class PageSession {
  constructor(browser, id, target) {
    this.browser = browser;
    this.id = id;
    this.target = target;
    this.listeners = new Map();
    this.closed = false;
  }

  on(event, callback) {
    const callbacks = this.listeners.get(event) ?? [];
    callbacks.push(callback);
    this.listeners.set(event, callbacks);
  }

  send(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new Error("CDP page closed"));
    return this.browser.send(method, params, timeoutMs, this.id);
  }

  async evaluate(expression, timeoutMs = 10000) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture: false,
    }, timeoutMs);
    if (exceptionDetails) throw new Error("Renderer evaluation failed");
    return result?.value;
  }

  close() {
    if (this.closed) return;
    this.browser.releasePage(this.id);
    this.browser.send("Target.detachFromTarget", { sessionId: this.id }).catch(() => {});
  }
}

export async function connectBrowserDiscovery(port, browserId, onTargetChange = () => {}, verifyOwner) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535
      || typeof browserId !== "string" || !browserIdPattern.test(browserId)) throw new Error("Invalid CDP identity");
  const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/${browserId}`);
  const session = new BrowserSession(socket);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP browser connection timed out")), 5000);
      for (const event of ["open", "error", "close"]) socket.addEventListener(event, () => {
        clearTimeout(timer);
        if (event === "open") resolve();
        else reject(new Error("CDP browser connection closed"));
      }, { once: true });
    });
    await verifyOwner();
    const pageIds = new Set();
    const notify = ({ targetInfo }) => {
      if (targetInfo?.type === "page") {
        pageIds.add(targetInfo.targetId);
        onTargetChange(targetInfo);
      }
    };
    session.on("Target.targetCreated", notify);
    session.on("Target.targetInfoChanged", notify);
    session.on("Target.targetDestroyed", ({ targetId }) => {
      if (pageIds.delete(targetId)) onTargetChange(null);
    });
    try {
      await session.send("Target.setDiscoverTargets", { discover: true });
    } catch (error) {
      if (session.closed || error.cdpCode !== -32601) throw error;
      console.error("[dream-skin] CDP target events unavailable; polling the verified browser");
    }
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log(await readBrowserId(Number(process.argv[2]))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
