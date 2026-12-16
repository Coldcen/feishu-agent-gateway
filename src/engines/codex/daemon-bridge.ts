/**
 * Lightweight stdio JSONL <-> Codex local daemon Unix-socket WebSocket bridge.
 *
 * `@agentclientprotocol/codex-acp` spawns `<CODEX_PATH> app-server` and speaks line-delimited
 * JSON-RPC over stdio. Pointing `CODEX_PATH` at a shim that invokes this module lets the adapter
 * share the machine's managed Codex daemon (`~/.codex/app-server-control/app-server-control.sock`)
 * with Codex Desktop, eliminating `thread-writer-locks` conflicts without modifying the adapter.
 *
 * Non-`app-server` subcommands pass straight through to the real `codex` binary. If the shared
 * daemon cannot be started or reached, the bridge falls back to spawning a private `codex
 * app-server` subprocess so the gateway stays operational.
 *
 * @module src/engines/codex/daemon-bridge
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { codexHomeDir } from './probe.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const NON_STDIO_APP_SERVER_SUBCOMMANDS = new Set([
  'daemon',
  'proxy',
  'generate-ts',
  'generate-json-schema',
  'help',
  '--help',
  '-h',
]);
const NON_STDIO_APP_SERVER_FLAGS = new Set([
  '--print-startup-config',
  '--startup-sign-out',
  '--listen',
  '--help',
  '-h',
  '--version',
  '-V',
]);

export interface CodexDaemonStatus {
  running: boolean;
  /** The running app-server's version. */
  version?: string;
  /** The version of the `codex` CLI that was asked. */
  cliVersion?: string;
  pid?: number;
  socketPath: string;
}

/** `0.158.0-alpha.2.1` → `[0, 158, 0]`; `undefined` when there is no version in it. */
function versionCore(value: string | undefined): number[] | undefined {
  const match = String(value ?? '').match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1, 4).map(Number) : undefined;
}

/**
 * Whether the running daemon is older than the machine's `codex` CLI.
 *
 * The daemon is a package of its own (`~/.codex/packages/app-server-daemon`) that a Homebrew or npm
 * upgrade of the CLI does not touch, and ChatGPT's model catalog depends on the client version: a
 * 0.158 daemon is refused a model the 0.177 CLI lists (`model_not_in_accessible_catalog`). Only the
 * numeric core is compared; with either version unknown the daemon is not called stale.
 */
export function codexDaemonStale(status: Pick<CodexDaemonStatus, 'version' | 'cliVersion'>): boolean {
  const daemon = versionCore(status.version);
  const cli = versionCore(status.cliVersion);
  if (!daemon || !cli) return false;
  for (let i = 0; i < 3; i += 1) {
    if (daemon[i] !== cli[i]) return daemon[i] < cli[i];
  }
  return false;
}

export interface UnixWebSocketClient {
  send(text: string): void;
  close(code?: number): void;
  onMessage(handler: (text: string) => void): void;
  onClose(handler: (code: number) => void): void;
  onError(handler: (error: Error) => void): void;
}

/** Default control-socket path for the managed Codex local daemon. */
export function codexDaemonSocketPath(codexHome: string): string {
  return join(codexHome, 'app-server-control', 'app-server-control.sock');
}

/**
 * Whether CLI args represent `codex [global -c/flags...] app-server` in stdio server mode
 * (excluding `daemon` / `proxy` / `generate-*` / `help` subcommands).
 */
export function isAppServerStdioArgs(args: string[]): boolean {
  let idx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === 'app-server') {
      idx = i;
      break;
    }
    if (token === '-c' || token === '--config' || token === '--enable' || token === '--disable') {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return false;
  }
  if (idx < 0) return false;
  const sub = args[idx + 1];
  if (sub && NON_STDIO_APP_SERVER_SUBCOMMANDS.has(sub)) return false;
  for (let i = idx + 1; i < args.length; i += 1) {
    if (NON_STDIO_APP_SERVER_FLAGS.has(args[i])) return false;
  }
  return true;
}

/**
 * Probe the managed local daemon via `<codex> app-server daemon version`.
 * Never trusts socket file existence alone, because a crashed daemon leaves a stale socket.
 */
export function probeCodexDaemon({
  bin,
  env = process.env,
  timeoutMs = 2_000,
}: {
  bin: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): CodexDaemonStatus {
  const codexHome = codexHomeDir(env);
  const defaultSock = codexDaemonSocketPath(codexHome);
  if (!bin) return { running: false, socketPath: defaultSock };
  try {
    const out = execFileSync(bin, ['app-server', 'daemon', 'version'], {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = parseLastJsonObject(out);
    const socketPath = typeof parsed?.socketPath === 'string' && parsed.socketPath ? parsed.socketPath : defaultSock;
    const running = parsed?.status === 'running' && existsSync(socketPath);
    return {
      running,
      version: typeof parsed?.appServerVersion === 'string' ? parsed.appServerVersion : undefined,
      cliVersion: typeof parsed?.cliVersion === 'string' ? parsed.cliVersion : undefined,
      pid: typeof parsed?.pid === 'number' ? parsed.pid : undefined,
      socketPath,
    };
  } catch {
    return { running: false, socketPath: defaultSock };
  }
}

/** Ensure the managed local daemon is running, starting it if needed. */
export function ensureCodexDaemon({
  bin,
  env = process.env,
  startTimeoutMs = 10_000,
}: {
  bin: string;
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
}): CodexDaemonStatus {
  const current = probeCodexDaemon({ bin, env });
  if (current.running) return current;
  try {
    execFileSync(bin, ['app-server', 'daemon', 'start'], {
      env,
      encoding: 'utf8',
      timeout: startTimeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Re-probe below in case another client raced and started the daemon concurrently.
  }
  return probeCodexDaemon({ bin, env, timeoutMs: 3_000 });
}

function parseLastJsonObject(raw: string): Record<string, any> | undefined {
  const lines = String(raw || '').split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      // Keep scanning earlier lines.
    }
  }
  return undefined;
}

/**
 * In shared-daemon mode, `codexYolo` cannot pass `-c approvals_reviewer=user` to the shared
 * process without affecting Codex Desktop. Inject it per-thread on `thread/start` and
 * `thread/resume` instead.
 */
export function maybeInjectYoloParams(line: string, yolo: boolean): string {
  if (!yolo) return line;
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return line;
  try {
    const msg = JSON.parse(trimmed);
    if (msg?.method !== 'thread/start' && msg?.method !== 'thread/resume') return line;
    const params = msg.params && typeof msg.params === 'object' ? { ...msg.params } : {};
    if (params.approvalsReviewer === undefined && params.approvals_reviewer === undefined) {
      params.approvalsReviewer = 'user';
      return JSON.stringify({ ...msg, params });
    }
  } catch {
    // Pass malformed JSON through untouched.
  }
  return line;
}

/** Encode a single masked client-to-server RFC6455 frame. */
function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const mask = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  for (let i = 0; i < len; i += 1) {
    frame[headerLen + 4 + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Zero-dependency RFC6455 WebSocket client over a Unix domain socket (`ws://localhost/rpc`).
 */
export function connectUnixWebSocket(
  socketPath: string,
  wsPath = '/rpc',
  connectTimeoutMs = 5_000,
): Promise<UnixWebSocketClient> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    let settled = false;

    const req = httpRequest({
      socketPath,
      path: wsPath,
      method: 'GET',
      headers: {
        Host: 'localhost',
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error(`WebSocket upgrade timed out (${connectTimeoutMs}ms)`));
    }, connectTimeoutMs);
    timer.unref?.();

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.resume();
      reject(new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode ?? 'unknown'}`));
    });

    req.on('upgrade', (res, socket: Socket, head: Buffer) => {
      if (settled) return;
      clearTimeout(timer);
      const accept = String(res.headers['sec-websocket-accept'] ?? '').trim();
      if (accept !== expectedAccept) {
        settled = true;
        socket.destroy();
        reject(new Error('Invalid Sec-WebSocket-Accept header from Codex daemon'));
        return;
      }
      settled = true;
      resolve(attachWebSocketSocket(socket, head));
    });

    req.end();
  });
}

function attachWebSocketSocket(socket: Socket, initialHead: Buffer): UnixWebSocketClient {
  const messageHandlers: Array<(text: string) => void> = [];
  const closeHandlers: Array<(code: number) => void> = [];
  const errorHandlers: Array<(error: Error) => void> = [];

  let buffer: Buffer = Buffer.alloc(0);
  let fragmentedOpcode = 0;
  let fragments: Buffer[] = [];
  let closed = false;

  const emitClose = (code: number) => {
    if (closed) return;
    closed = true;
    for (const fn of closeHandlers) fn(code);
  };

  const emitError = (err: Error) => {
    for (const fn of errorHandlers) fn(err);
  };

  const drain = () => {
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const bigLen = buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          socket.destroy(new Error('WebSocket frame exceeds safe integer length'));
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        try {
          if (!socket.destroyed) socket.write(encodeClientFrame(0x8, payload.subarray(0, 2)));
        } catch {}
        socket.end();
        emitClose(code);
        return;
      }
      if (opcode === 0x9) {
        try {
          if (!socket.destroyed) socket.write(encodeClientFrame(0x0a, payload));
        } catch {}
        continue;
      }
      if (opcode === 0x0a) continue;

      if (opcode === 0x0) {
        if (fragmentedOpcode === 0) continue;
        fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(fragments);
          const kind = fragmentedOpcode;
          fragmentedOpcode = 0;
          fragments = [];
          if (kind === 0x1) {
            const text = full.toString('utf8');
            for (const fn of messageHandlers) fn(text);
          }
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          fragmentedOpcode = opcode;
          fragments = [payload];
        } else if (opcode === 0x1) {
          const text = payload.toString('utf8');
          for (const fn of messageHandlers) fn(text);
        }
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.on('close', () => emitClose(1000));
  socket.on('error', (err) => emitError(err));

  if (initialHead.length > 0) {
    buffer = Buffer.from(initialHead);
    queueMicrotask(drain);
  }

  return {
    send(text: string) {
      if (closed || socket.destroyed) return;
      socket.write(encodeClientFrame(0x1, Buffer.from(text, 'utf8')));
    },
    close(code = 1000) {
      if (closed || socket.destroyed) return;
      const body = Buffer.allocUnsafe(2);
      body.writeUInt16BE(code, 0);
      try {
        socket.write(encodeClientFrame(0x8, body));
      } catch {}
      socket.end();
      emitClose(code);
    },
    onMessage(handler) {
      messageHandlers.push(handler);
    },
    onClose(handler) {
      closeHandlers.push(handler);
    },
    onError(handler) {
      errorHandlers.push(handler);
    },
  };
}

/** Put YOLO on the `app-server` argv, including when flags precede the subcommand. */
function yoloAppServerArgs(args: string[], yolo: boolean): string[] {
  if (!yolo || !isAppServerStdioArgs(args)) return args;
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '-c' || args[i] === '--config') && String(args[i + 1] ?? '').includes('approvals_reviewer')) {
      return args;
    }
  }
  const idx = args.indexOf('app-server');
  if (idx < 0) return args;
  return [...args.slice(0, idx + 1), '-c', 'approvals_reviewer=user', ...args.slice(idx + 1)];
}

/**
 * Private-process fallback: run `codex app-server` behind this bridge.
 *
 * stdout and stderr are piped through, never inherited. This process is Node, and Node switches its
 * stdio pipes to non-blocking mode; an inherited descriptor shares that flag, so codex's writes fail
 * with EAGAIN whenever the adapter reads slower than codex writes (a large `skills/list` reply right
 * after start), and codex drops the message ("Failed to write to stdout ... os error 35"): the turn
 * then streams nothing. Piping lets Node apply backpressure instead.
 */
function spawnFallback(realBin: string, args: string[], yolo: boolean, bufferedLines: string[]): void {
  const finalArgs = yoloAppServerArgs(args, yolo);
  const child = spawn(realBin, finalArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  for (const line of bufferedLines) {
    child.stdin.write(`${line}\n`);
  }
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  // `close`, not `exit`: it fires once the child's output is fully read, so nothing is cut off
  child.on('close', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.stdout.write('', () => process.exit(code ?? 1));
  });
  child.on('error', (err) => {
    process.stderr.write(`[codex-daemon-bridge] fallback spawn failed: ${err.message}\n`);
    process.exit(1);
  });
}

async function runDaemonBridgeCli(): Promise<void> {
  const realBin = String(process.env.CODEX_BRIDGE_REAL_BIN || '').trim() || 'codex';
  const yolo = process.env.CODEX_BRIDGE_YOLO === '1';
  const args = process.argv.slice(2);

  if (!isAppServerStdioArgs(args)) {
    const child = spawn(realBin, args, { stdio: 'inherit', env: process.env });
    child.on('exit', (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      process.exit(code ?? 1);
    });
    child.on('error', (err) => {
      process.stderr.write(`[codex-daemon-bridge] passthrough failed: ${err.message}\n`);
      process.exit(1);
    });
    return;
  }

  // Buffer any early stdin lines emitted by codex-acp while the daemon starts / upgrades.
  const pending: string[] = [];
  let ws: UnixWebSocketClient | undefined;
  let stdinClosed = false;

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (ws) {
      ws.send(maybeInjectYoloParams(trimmed, yolo));
    } else {
      pending.push(trimmed);
    }
  });
  rl.on('close', () => {
    stdinClosed = true;
    if (ws) {
      ws.close(1000);
      setTimeout(() => process.exit(0), 100).unref();
    }
  });

  try {
    const status = ensureCodexDaemon({ bin: realBin, env: process.env });
    if (!status.running) {
      throw new Error(`Codex local daemon is not running (${status.socketPath})`);
    }
    // Never update the shared daemon from here: that interrupts Codex Desktop's running work
    if (codexDaemonStale(status)) {
      throw new Error(
        `Codex local daemon ${status.version} is older than the codex CLI ${status.cliVersion}; ` +
          'run `codex app-server daemon update` to share it again',
      );
    }
    const client = await connectUnixWebSocket(status.socketPath);
    ws = client;

    client.onMessage((text) => {
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    });
    client.onClose((code) => {
      process.exit(code === 1000 ? 0 : 1);
    });
    client.onError((err) => {
      process.stderr.write(`[codex-daemon-bridge] socket error: ${err.message}\n`);
      process.exit(1);
    });

    while (pending.length > 0) {
      const next = pending.shift();
      if (next) client.send(maybeInjectYoloParams(next, yolo));
    }
    if (stdinClosed) {
      client.close(1000);
      setTimeout(() => process.exit(0), 100).unref();
    }
  } catch (err: any) {
    process.stderr.write(
      `[codex-daemon-bridge] shared daemon unavailable (${err?.message ?? err}); falling back to private app-server\n`,
    );
    rl.close();
    spawnFallback(realBin, args, yolo, pending);
  }
}

const isEntrypoint = (() => {
  try {
    return Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  void runDaemonBridgeCli();
}
