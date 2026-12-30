import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { crc16, decodeFrames, encodeFrame, isLocalAddress, pairM2, readM2Status } from "../src/m2-direct.js";

type Request = { method: string; url: string; data: Record<string, unknown>; transactionId: number; sessionToken?: string };
type Answer = { code: number; data?: unknown; message?: string } | "close" | undefined;

// The fake laser needs a certificate, which OpenSSL makes for each run.
const hasOpenssl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
const skip = hasOpenssl ? false : "OpenSSL is not installed";

let dir: string;
const certificates: { key: Buffer; cert: Buffer }[] = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "m2-direct-test-"));
  if (!hasOpenssl) return;
  for (const name of ["one", "two"]) {
    const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.crt`)];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${name}`,
      "-keyout", key, "-out", cert], { stdio: "ignore" });
    certificates.push({ key: await readFile(key), cert: await readFile(cert) });
  }
});
after(() => rm(dir, { recursive: true, force: true }));

/** A stand-in for the laser. It records every request, so tests can check what was sent. */
async function fakeLaser(answer: (request: Request) => Answer, { mode = "Idle", certificate = 0 } = {}) {
  const requests: Request[] = [];
  const server = createServer(certificates[certificate]!);
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket: WebSocket) => {
    const push = { type: "request", method: "REPORT", data: { "/v1/platform/device/state": { mode } } };
    // Split one frame over two messages, as the real protocol allows.
    const frame = encodeFrame(push);
    socket.send(frame.subarray(0, 7));
    socket.send(frame.subarray(7));
    socket.on("message", data => {
      for (const message of decodeFrames(data as Buffer).messages as Request[]) {
        requests.push(message);
        const reply = message.url === "/v1/user/ping" ? { code: 0 } : answer(message);
        if (reply === "close") return socket.terminate();
        if (reply) socket.send(encodeFrame({ type: "response", transactionId: message.transactionId, ...reply }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    requests, port: (server.address() as AddressInfo).port,
    stop: async () => {
      sockets.clients.forEach(client => client.terminate());
      await new Promise(resolve => server.close(resolve));
    }
  };
}

const allowed = new Set([
  "/v1/user/ping", "/v1/user/parity", "/v1/user/auth-status", "/v1/platform/device/machine-info",
  "/v1/project/running/status", "/v1/project/peripheral/lid", "/v1/project/laser-head/info",
  "/v1/project/laser-head/get-temp", "/v1/project/process/statistics"
]);
const assertOnlyReads = (requests: Request[]) => {
  assert.ok(requests.length);
  for (const { method, url } of requests) assert.ok(method === "GET" && allowed.has(url), `${method} ${url}`);
};

test("frames carry the documented checksum and survive noise", () => {
  assert.equal(crc16(Buffer.from("123456789")), 0xbb3d);
  const frame = encodeFrame({ hello: 1 });
  const damaged = Buffer.from(frame);
  damaged[12]! ^= 0xff;
  const { messages, rest } = decodeFrames(Buffer.concat([Buffer.from([1, 0xba, 2]), damaged, frame, frame.subarray(0, 5)]));
  assert.deepEqual(messages, [{ hello: 1 }]);
  assert.deepEqual(rest, frame.subarray(0, 5));
});

test("only private network addresses are accepted", () => {
  for (const host of ["192.168.1.2", "10.0.0.1", "172.16.0.1", "127.0.0.1"]) assert.ok(isLocalAddress(host), host);
  for (const host of ["8.8.8.8", "172.32.0.1", "example.com", "192.168.1.2/x", "192.168.1.999"]) assert.ok(!isLocalAddress(host), host);
});

test("pairs with a button press, then reads status, sending only reads", { skip }, async () => {
  let polls = 0;
  const laser = await fakeLaser(({ url, data, sessionToken }) => {
    if (url === "/v1/user/parity") {
      return data.token === "kept" ? { code: 0, data: { sessionToken: "s2" } } : { code: 406, data: { authState: "DENIED" } };
    }
    if (url === "/v1/user/auth-status") {
      return ++polls < 2 ? { code: 1 } : { code: 0, data: { token: "kept", sessionToken: "s1" } };
    }
    if (sessionToken !== "s2") return { code: 403, message: "session token invalid or expired" };
    if (url === "/v1/project/peripheral/lid") return { code: 0, data: { state: false } };
    if (url === "/v1/project/running/status") return { code: 0, data: { state: "Working" } };
    if (url === "/v1/project/laser-head/get-temp") return { code: 5, message: "nope" };
    return { code: 0, data: { url } };
  });
  const options = { storePath: join(dir, "paired", "m2.json"), port: laser.port };
  try {
    await assert.rejects(readM2Status({ host: "127.0.0.1" }, options), /Run m2_pair first/);
    assert.equal(laser.requests.length, 0);
    const paired = await pairM2({ host: "127.0.0.1", waitSeconds: 15 }, options);
    assert.deepEqual(paired, { paired: true, alreadyPaired: false, host: "127.0.0.1", saved: true });
    assert.equal((await stat(options.storePath)).mode & 0o777, process.platform === "win32" ? 0o666 : 0o600);

    const status = await readM2Status({}, options);
    assert.equal(status.mode, "Working");
    assert.equal(status.lidOpen, false);
    assert.match(status.unavailable!.headTemperature!, /5 nope/);
    assert.ok(!JSON.stringify(status).includes("kept"));
    assertOnlyReads(laser.requests);
  } finally {
    await laser.stop();
  }
});

test("keeps trying when another program interrupts pairing", { skip }, async () => {
  let attempts = 0;
  const laser = await fakeLaser(({ url }) => {
    if (url === "/v1/user/parity") return { code: 406 };
    attempts++;
    return attempts === 1 ? { code: 503, message: "device is busy" } : attempts === 2 ? "close" : { code: 0, data: { token: "t" } };
  });
  try {
    const options = { storePath: join(dir, "retry.json"), port: laser.port };
    assert.equal((await pairM2({ host: "127.0.0.1", waitSeconds: 20 }, options)).paired, true);
    assert.equal(attempts, 3);
    assertOnlyReads(laser.requests);
  } finally {
    await laser.stop();
  }
});

test("does not ask to pair during a job", { skip }, async () => {
  const laser = await fakeLaser(() => ({ code: 0 }), { mode: "P_PROCESSING" });
  try {
    await assert.rejects(pairM2({ host: "127.0.0.1", waitSeconds: 10 }, { storePath: join(dir, "busy.json"), port: laser.port }), /busy/);
    assert.ok(laser.requests.every(({ url }) => url === "/v1/user/ping"));
  } finally {
    await laser.stop();
  }
});

test("sends nothing to a machine with a different certificate", { skip }, async () => {
  const storePath = join(dir, "pinned.json");
  const first = await fakeLaser(() => ({ code: 0, data: { token: "secret" } }));
  await pairM2({ host: "127.0.0.1", waitSeconds: 10 }, { storePath, port: first.port }).finally(first.stop);
  const other = await fakeLaser(() => ({ code: 0 }), { certificate: 1 });
  try {
    await assert.rejects(readM2Status({}, { storePath, port: other.port }), /not the laser that was paired/);
    assert.equal(other.requests.length, 0);
  } finally {
    await other.stop();
  }
});
