/**
 * Read-only network client for the xTool M2. It pairs with the laser and reads its status without xTool Studio.
 *
 * Safety: `read` is the only method that sends anything. It always sends GET, and only to a path in `reads`.
 * Nothing here can move the head, fire the laser, change a setting, or upload a file. Keep it that way.
 *
 * The protocol follows the community notes at https://github.com/thecodingdad/ha-xtool/blob/main/docs/PROTOCOL.md.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import WebSocket from "ws";

const reads = {
  ping: "/v1/user/ping",
  pair: "/v1/user/parity",
  pairStatus: "/v1/user/auth-status",
  machine: "/v1/platform/device/machine-info",
  running: "/v1/project/running/status",
  lid: "/v1/project/peripheral/lid",
  head: "/v1/project/laser-head/info",
  headTemperature: "/v1/project/laser-head/get-temp",
  statistics: "/v1/project/process/statistics"
} as const;
type Read = keyof typeof reads;

const jsonFrame = 4;
const maxFrameBytes = 1024 * 1024;
const pingId = 65510;

export function crc16(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

export function encodeFrame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(10);
  header.writeUInt16BE(0xbabe, 0);
  header.writeUIntBE(payload.length, 2, 3);
  header.writeUInt8(jsonFrame, 5);
  header.writeUInt16BE(crc16(payload), 6);
  header.writeUInt16BE(crc16(header.subarray(0, 8)), 8);
  return Buffer.concat([header, payload]);
}

/** Take every complete JSON message from the buffer, skipping bytes that fail their checksum. */
export function decodeFrames(buffer: Buffer): { messages: unknown[]; rest: Buffer } {
  const messages: unknown[] = [];
  let at = 0;
  while (buffer.length - at >= 10) {
    const length = buffer.readUIntBE(at + 2, 3);
    if (buffer.readUInt16BE(at) !== 0xbabe || length > maxFrameBytes ||
        crc16(buffer.subarray(at, at + 8)) !== buffer.readUInt16BE(at + 8)) {
      at++;
      continue;
    }
    if (buffer.length - at < 10 + length) break;
    const type = buffer.readUInt8(at + 5);
    const payload = buffer.subarray(at + 10, at + 10 + length);
    if (!(type & 0x80) && crc16(payload) !== buffer.readUInt16BE(at + 6)) {
      at++;
      continue;
    }
    at += 10 + length;
    if ((type & 0x7f) !== jsonFrame) continue;
    try {
      messages.push(JSON.parse(payload.toString("utf8")));
    } catch {
      // A frame that isn't JSON carries nothing this client reads.
    }
  }
  return { messages, rest: buffer.subarray(at) };
}

type Reply = { code: number; data: Record<string, unknown>; message: string };
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;

class M2Connection {
  /** Last mode the laser announced by itself, such as "Idle". */
  mode: string | undefined;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
  private sessionToken: string | undefined;
  private heartbeat: NodeJS.Timeout | undefined;

  private constructor(private readonly socket: WebSocket, readonly fingerprint: string) {
    socket.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const { messages, rest } = decodeFrames(Buffer.concat([this.buffer, data as Buffer]));
      this.buffer = Buffer.from(rest);
      messages.forEach(message => this.receive(record(message)));
    });
    socket.on("close", () => this.fail(new Error("The laser closed the connection.")));
    socket.on("error", error => this.fail(error));
    this.heartbeat = setInterval(() => { this.read("ping").catch(() => {}); }, 3000);
  }

  /** Connect. With `fingerprint`, refuse a machine whose certificate isn't the one seen when pairing. */
  static open(host: string, port: number, fingerprint?: string): Promise<M2Connection> {
    return new Promise((resolve, reject) => {
      // The laser's certificate is signed by xTool's private authority, so it can't be checked the usual way.
      const socket = new WebSocket(`wss://${host}:${port}/websocket?id=${Date.now()}&function=instruction`, {
        rejectUnauthorized: false, handshakeTimeout: 5000, maxPayload: maxFrameBytes, followRedirects: false
      });
      let seen = "";
      socket.once("upgrade", response => {
        seen = (response.socket as TLSSocket).getPeerCertificate().fingerprint256 ?? "";
      });
      socket.once("error", error => reject(new Error(
        `Could not reach the laser at ${host}. Check that it is on and on this network. (${error.message})`)));
      socket.once("open", () => {
        if (!seen || (fingerprint && fingerprint !== seen)) {
          socket.terminate();
          reject(new Error(`The machine at ${host} is not the laser that was paired. Nothing was sent to it. ` +
            "If the laser was replaced or reset, run m2_pair again with forget set to true."));
          return;
        }
        resolve(new M2Connection(socket, seen));
      });
    });
  }

  private receive(message: Record<string, unknown>) {
    const data = record(message.data);
    if (message.type === "response") {
      const id = Number(message.transactionId ?? data.transactionId);
      const waiter = this.waiting.get(id);
      this.waiting.delete(id);
      waiter?.resolve({ code: Number(message.code), data, message: text(message.message) ?? text(message.msg) ?? "" });
      return;
    }
    // The laser names the event in `url`, or uses the event path as a key inside `data`.
    const path = "/v1/platform/device/state";
    const state = message.url === path ? data : record(data[path]);
    this.mode = text(state.mode) ?? text(record(state.curMode).mode) ?? this.mode;
  }

  private fail(error: Error) {
    clearInterval(this.heartbeat);
    for (const waiter of this.waiting.values()) waiter.reject(error);
    this.waiting.clear();
  }

  private read(name: Read, data: Record<string, unknown> = {}, timeoutMs = 5000): Promise<Reply> {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("The laser closed the connection."));
    const transactionId = name === "ping" ? pingId : this.nextId++;
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(transactionId);
        reject(new Error(`The laser did not answer ${reads[name]} in time.`));
      }, timeoutMs);
      this.waiting.set(transactionId, {
        resolve: reply => { clearTimeout(timer); resolve(reply); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      this.socket.send(encodeFrame({
        type: "request", method: "GET", url: reads[name], params: {}, data, timestamp: Date.now(), transactionId,
        ...(this.sessionToken ? { sessionToken: this.sessionToken } : {})
      }));
    });
  }

  /** Sign in. `code` is 0 when accepted and 406 when someone has to press the button on the laser. */
  async signIn(token = ""): Promise<{ code: number; token?: string }> {
    // These fixed values identify a guest client. They are the same for everyone and aren't a secret.
    return this.accept(await this.read("pair", {
      userID: "mk-guest", userKey: "bWFrZWJsb2NrLXh0b29s",
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, token
    }));
  }

  async pairingResult(timeoutMs: number) {
    return this.accept(await this.read("pairStatus", {}, timeoutMs));
  }

  private accept({ code, data }: Reply) {
    if (code === 0) this.sessionToken = text(data.sessionToken) ?? this.sessionToken;
    return { code, token: text(data.token) };
  }

  async status() {
    const names = ["machine", "running", "lid", "head", "headTemperature", "statistics"] as const;
    const readings: Record<string, unknown> = {};
    const unavailable: Record<string, string> = {};
    for (const name of names) {
      try {
        const reply = await this.read(name);
        if (reply.code === 0) readings[name] = reply.data;
        else unavailable[name] = `The laser answered ${reply.code} ${reply.message}`.trim();
      } catch (error) {
        unavailable[name] = error instanceof Error ? error.message : String(error);
      }
    }
    return { readings, unavailable };
  }

  close() {
    this.fail(new Error("The connection was closed."));
    this.socket.terminate();
  }
}

type Paired = { token: string; fingerprint: string };
type Store = { lastHost?: string; lasers: Record<string, Paired> };

export interface M2Options {
  /** Where the pairing is kept. It lets anyone who has it connect to the laser, so only the user can read it. */
  storePath?: string;
  port?: number;
}

const defaultStore = () => join(homedir(), ".config", "xtool-studio-mcp", "m2.json");

async function loadStore(path: string): Promise<Store> {
  try {
    const saved = JSON.parse(await readFile(path, "utf8")) as Store;
    return { lastHost: saved.lastHost, lasers: saved.lasers ?? {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { lasers: {} };
    throw new Error(`Could not read the saved pairing in ${path}.`);
  }
}

async function saveStore(path: string, store: Store) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(store, null, 2), { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

/** Only addresses on a private network, so a pairing is never sent across the internet. */
export function isLocalAddress(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || parts.some(part => part > 255)) return false;
  const [a, b] = parts as [number, number];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

function chooseHost(host: string | undefined, store: Store): string {
  const chosen = host ?? process.env.XTOOL_M2_HOST ?? store.lastHost;
  if (!chosen) throw new Error("Give the laser's IP address as host. It is shown in xTool Studio's device details.");
  if (!isLocalAddress(chosen)) throw new Error("host must be the laser's IPv4 address on the local network.");
  return chosen;
}

const busyMode = /work|process|fram|pause|print|measur|cut|engrav|upgrad/i;

export async function pairM2(
  { host, waitSeconds = 50, forget = false }: { host?: string; waitSeconds?: number; forget?: boolean },
  options: M2Options = {}
) {
  const path = options.storePath ?? defaultStore();
  const store = await loadStore(path);
  const target = chooseHost(host, store);
  if (forget) delete store.lasers[target];
  const saved = store.lasers[target];
  const deadline = Date.now() + waitSeconds * 1000;
  let interruptions = 0;
  let windowsMissed = 0;

  while (Date.now() < deadline) {
    const laser = await M2Connection.open(target, options.port ?? 28900, saved?.fingerprint);
    const finish = async (token: string | undefined, alreadyPaired: boolean) => {
      const kept = token ?? saved?.token;
      if (kept) store.lasers[target] = { token: kept, fingerprint: laser.fingerprint };
      store.lastHost = target;
      await saveStore(path, store);
      return { paired: true, alreadyPaired, host: target, saved: Boolean(kept) };
    };
    try {
      // Asking to pair interrupts the laser, so don't when it announces a job. It may announce nothing before pairing.
      await delay(1000);
      if (laser.mode && busyMode.test(laser.mode)) {
        throw new Error(`The laser is busy (${laser.mode}). Pair when it is idle.`);
      }
      let result = await laser.signIn(saved?.token);
      if (result.code === 0) return await finish(result.token, Boolean(saved));
      while (result.code === 406 || ![0, 409, 410, 503].includes(result.code)) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const asked = Date.now();
        result = await laser.pairingResult(Math.min(left, 20000)).catch(error => {
          if (error instanceof Error && error.message.includes("in time")) return { code: 406, token: undefined };
          throw error;
        });
        if (result.code !== 0 && Date.now() - asked < 1000) await delay(1000);
      }
      if (result.code === 0) return await finish(result.token, false);
      if (result.code === 410) windowsMissed++;
      else if (result.code !== 406) interruptions++;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("closed the connection")) throw error;
      interruptions++;
    } finally {
      laser.close();
    }
    await delay(Math.max(0, Math.min(1500, deadline - Date.now())));
  }
  throw new Error("Pairing did not finish. " + (interruptions
    ? `Something interrupted it ${interruptions} time(s). Another program connected to the laser, such as xTool Studio or ` +
      "Home Assistant, can do that. Close or pause it and try again."
    : "The button on the laser was not pressed in time.") + (windowsMissed ? ` The laser stopped waiting ${windowsMissed} time(s).` : ""));
}

export async function readM2Status({ host }: { host?: string }, options: M2Options = {}) {
  const path = options.storePath ?? defaultStore();
  const store = await loadStore(path);
  const target = chooseHost(host, store);
  const saved = store.lasers[target];
  if (!saved) throw new Error(`This server is not paired with the laser at ${target}. Run m2_pair first.`);
  const laser = await M2Connection.open(target, options.port ?? 28900, saved.fingerprint);
  try {
    const { code, token } = await laser.signIn(saved.token);
    if (code === 406) throw new Error("The laser no longer accepts this pairing. Run m2_pair again.");
    if (code !== 0) throw new Error(`The laser refused the connection (${code}). It may be busy with another program.`);
    if (token && token !== saved.token) {
      store.lasers[target] = { ...saved, token };
      await saveStore(path, store);
    }
    const { readings, unavailable } = await laser.status();
    const lid = record(readings.lid).state;
    return {
      host: target,
      mode: text(record(readings.running).state) ?? laser.mode ?? null,
      lidOpen: typeof lid === "boolean" ? lid : null,
      readAt: new Date().toISOString(),
      readings,
      ...(Object.keys(unavailable).length ? { unavailable } : {})
    };
  } finally {
    laser.close();
  }
}
