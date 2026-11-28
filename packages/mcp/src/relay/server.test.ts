import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  RELAY_PORTS,
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  SELF_BUILT_EXTENSION_ID,
  createPairingNonce,
  pairingCommitment,
  verifyWelcome,
} from "@zed-browser-mcp/protocol";
import { loadOrCreateIdentity, signPairingPayload } from "../daemon/identity.js";
import { AllowedExtensionIds } from "./extension-ids.js";
import { RelayServer } from "./server.js";

const tempDirs: string[] = [];
const openServers: RelayServer[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zed-mcp-relay-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rawHttpGet(
  port: number,
  reqPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function expectWsRejected(url: string, headers: Record<string, string>): Promise<number | string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once("open", () => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error(`Expected WebSocket to be rejected for ${url}`));
      }
    });
    ws.once("unexpected-response", (_req, res) => {
      if (!settled) {
        settled = true;
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        resolve(err.message);
      }
    });
    ws.once("close", (code) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    });
  });
}

function expectWsOpen(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

describe("identity & AllowedExtensionIds", () => {
  it("creates identity.json atomically with 0600 permissions and handles concurrent races", async () => {
    const home = makeTempDir();
    const [a, b] = await Promise.all([loadOrCreateIdentity(home), loadOrCreateIdentity(home)]);
    expect(a.publicKey).toBe(b.publicKey);
    expect(a.privateKey).toBe(b.privateKey);

    const stat = fs.statSync(path.join(home, "identity.json"));
    expect(stat.mode & 0o777).toBe(0o600);

    const challenge = createPairingNonce();
    const commitment = await pairingCommitment(createPairingNonce());
    const signature = await signPairingPayload(a, challenge, 42123, commitment);
    const ok = await verifyWelcome(
      {
        type: "welcome",
        protocolVersion: RELAY_PROTOCOL_VERSION,
        publicKey: a.publicKey,
        pairingCommitment: commitment,
        signature,
      },
      challenge,
      42123,
    );
    expect(ok).toBe(true);
  });

  it("loads allowed extension IDs from built-in, env, dev-extension-ids, and thin session registration", () => {
    const home = makeTempDir();
    const envId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const fileId = "cccccccccccccccccccccccccccccccc";
    const sessionId = "dddddddddddddddddddddddddddddddd";

    fs.writeFileSync(path.join(home, "dev-extension-ids"), `# local dev\n${fileId}\n`);

    const allowed = new AllowedExtensionIds({
      homeDir: home,
      envValue: `${envId}, invalid-id`,
    });

    expect(allowed.isAllowed(SELF_BUILT_EXTENSION_ID)).toBe(true);
    expect(allowed.isAllowed(envId)).toBe(true);
    expect(allowed.isAllowed(fileId)).toBe(true);
    expect(allowed.isAllowed(sessionId)).toBe(false);

    allowed.addSessionIds("thin-1", [sessionId]);
    expect(allowed.isAllowed(sessionId)).toBe(true);
    expect(allowed.isOriginAllowed(`chrome-extension://${sessionId}`)).toBe(true);

    allowed.removeSessionIds("thin-1");
    expect(allowed.isAllowed(sessionId)).toBe(false);
  });
});

describe("RelayServer", () => {
  it("binds strictly to 127.0.0.1 on ephemeral port and rejects DNS-rebinding Host headers", async () => {
    const allowed = new AllowedExtensionIds();
    const server = new RelayServer({ port: 0, allowedExtensionIds: allowed });
    openServers.push(server);
    await server.start();

    expect(server.port).toBeGreaterThan(0);
    expect(RELAY_PORTS as readonly number[]).not.toContain(server.port);

    // Valid Host header succeeds on GET /status
    const okRes = await fetch(`http://127.0.0.1:${server.port}/status`);
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as Record<string, unknown>;
    expect(body.product).toBe(RELAY_PRODUCT);
    expect(body.protocolVersion).toBe(RELAY_PROTOCOL_VERSION);
    expect(body.token).toBeUndefined();

    // DNS rebinding Host header rejected on HTTP and WebSocket
    const httpRebind = await rawHttpGet(server.port, "/status", {
      Host: `evil.example:${server.port}`,
    });
    expect(httpRebind.status).toBe(403);

    const httpWrongPort = await rawHttpGet(server.port, "/status", {
      Host: "localhost",
    });
    expect(httpWrongPort.status).toBe(403);

    const wsRebindStatus = await expectWsRejected(`ws://127.0.0.1:${server.port}/extension`, {
      Host: `evil.example:${server.port}`,
      Origin: `chrome-extension://${SELF_BUILT_EXTENSION_ID}`,
    });
    expect(wsRebindStatus).toBe(403);
  });

  it("sets CORS headers on /status only for chrome-extension:// origins", async () => {
    const allowed = new AllowedExtensionIds();
    const server = new RelayServer({ port: 0, allowedExtensionIds: allowed });
    openServers.push(server);
    await server.start();

    const extOrigin = `chrome-extension://${SELF_BUILT_EXTENSION_ID}`;
    const extRes = await fetch(`http://127.0.0.1:${server.port}/status`, {
      headers: { Origin: extOrigin },
    });
    expect(extRes.status).toBe(200);
    expect(extRes.headers.get("access-control-allow-origin")).toBe(extOrigin);

    const webRes = await fetch(`http://127.0.0.1:${server.port}/status`, {
      headers: { Origin: "https://attacker.example" },
    });
    expect(webRes.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("enforces Origin allowlist on /extension", async () => {
    const extraId = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const allowed = new AllowedExtensionIds({ extraIds: [extraId] });
    let extensionConnections = 0;
    const server = new RelayServer({
      port: 0,
      allowedExtensionIds: allowed,
      onExtensionConnection: (ws) => {
        extensionConnections += 1;
        ws.close();
      },
    });
    openServers.push(server);
    await server.start();

    // Reject missing Origin, web Origin, and unknown extension Origin
    expect(await expectWsRejected(`ws://127.0.0.1:${server.port}/extension`, {})).toBe(403);
    expect(
      await expectWsRejected(`ws://127.0.0.1:${server.port}/extension`, {
        Origin: "https://evil.example",
      }),
    ).toBe(403);
    expect(
      await expectWsRejected(`ws://127.0.0.1:${server.port}/extension`, {
        Origin: "chrome-extension://ffffffffffffffffffffffffffffffff",
      }),
    ).toBe(403);

    // Accept allowlisted extension Origin
    const ws = await expectWsOpen(`ws://127.0.0.1:${server.port}/extension`, {
      Origin: `chrome-extension://${extraId}`,
    });
    ws.close();
    expect(extensionConnections).toBe(1);
  });

  it("enforces token and rejects browser Origin on /client, /cdp, and /shutdown", async () => {
    const allowed = new AllowedExtensionIds();
    let shutdownCalled = false;
    const server = new RelayServer({
      port: 0,
      allowedExtensionIds: allowed,
      onClientConnection: (ws) => ws.close(),
      onCdpConnection: (ws) => ws.close(),
      onShutdown: () => {
        shutdownCalled = true;
      },
    });
    openServers.push(server);
    await server.start();

    for (const endpoint of ["client", "cdp"]) {
      // Browser Origin rejected even with valid token
      expect(
        await expectWsRejected(`ws://127.0.0.1:${server.port}/${endpoint}?token=${server.token}`, {
          Origin: "https://evil.example",
        }),
      ).toBe(403);

      // Extension Origin also rejected on /client and /cdp
      expect(
        await expectWsRejected(`ws://127.0.0.1:${server.port}/${endpoint}?token=${server.token}`, {
          Origin: `chrome-extension://${SELF_BUILT_EXTENSION_ID}`,
        }),
      ).toBe(403);

      // Bad or missing token rejected
      expect(
        await expectWsRejected(`ws://127.0.0.1:${server.port}/${endpoint}?token=wrong-token`, {}),
      ).toBe(401);
      expect(await expectWsRejected(`ws://127.0.0.1:${server.port}/${endpoint}`, {})).toBe(401);

      // Valid token without Origin accepted
      const ws = await expectWsOpen(`ws://127.0.0.1:${server.port}/${endpoint}?token=${server.token}`);
      ws.close();
    }

    // POST /shutdown rejects Origin and bad token
    const badOriginShutdown = await fetch(
      `http://127.0.0.1:${server.port}/shutdown?token=${server.token}`,
      {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      },
    );
    expect(badOriginShutdown.status).toBe(403);

    const badTokenShutdown = await fetch(`http://127.0.0.1:${server.port}/shutdown?token=nope`, {
      method: "POST",
    });
    expect(badTokenShutdown.status).toBe(401);
    expect(shutdownCalled).toBe(false);

    const okShutdown = await fetch(`http://127.0.0.1:${server.port}/shutdown?token=${server.token}`, {
      method: "POST",
    });
    expect(okShutdown.status).toBe(200);
    expect(shutdownCalled).toBe(true);
  });
});
