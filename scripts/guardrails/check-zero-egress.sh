#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
script=$root/scripts/guardrails/check-zero-egress.sh
entry=
command_path=
preload_only=0
while (($#)); do
  case $1 in
    --root) root=${2:?--root requires a directory}; shift 2 ;;
    --server-entry) entry=${2:?--server-entry requires a Node entry point}; shift 2 ;;
    --server-cmd) command_path=${2:?--server-cmd requires an executable}; shift 2 ;;
    --preload-only) preload_only=1; shift ;;
    *) printf 'zero-egress: unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
done
cd -- "$root"
root=$PWD
if [[ -n $command_path && -n $entry ]]; then
  printf 'zero-egress: specify only one of --server-cmd and --server-entry\n' >&2
  exit 2
fi
if [[ -n $command_path ]]; then
  command_path=$(command -v -- "$command_path")
  case $command_path in /*) ;; *) command_path=$root/$command_path ;; esac
  server=("$command_path")
else
  if [[ -z $entry ]]; then
    entry=apps/server/src/bin.ts
  fi
  case $entry in /*) ;; *) entry=$root/$entry ;; esac
  if [[ ! -f $entry ]]; then
    printf 'zero-egress: server entry does not exist: %s\n' "$entry" >&2
    exit 2
  fi
  server=("$(command -v node)" "$entry")
fi
printf 'zero-egress: target %q' "${server[0]}"
printf ' %q' "${server[@]:1}"
printf '\n'
if [[ -f apps/server/src/environment/DirectEndpoints.ts ]] &&
  grep -qF '169.254.169.254' apps/server/src/environment/DirectEndpoints.ts; then
  printf 'zero-egress: DirectEndpoints must not probe the instance metadata address\n' >&2
  exit 1
fi

if ((preload_only == 0)) && command -v unshare >/dev/null && command -v ip >/dev/null &&
    unshare -rn -- ip link set lo up 2>/dev/null; then
  printf 'zero-egress: network namespace + Node preload\n'
  if [[ -n $command_path ]]; then override=(--server-cmd "$command_path")
  else override=(--server-entry "$entry"); fi
  exec unshare -rn -- bash -c 'ip link set lo up && exec bash "$@"' bash \
    "$script" --root "$root" --preload-only "${override[@]}"
fi

state=$(mktemp -d)
trap 'rm -rf -- "$state"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf 'zero-egress: running Node preload smoke\n'

cat > "$state/guard.cjs" <<'JS'
const fs = require('node:fs');
const net = require('node:net');
const dns = require('node:dns');
const { syncBuiltinESMExports } = require('node:module');
fs.appendFileSync(process.env.EGRESS_LOG, 'preload ' + process.pid + '\n');

function check(host, operation, sendsDnsPacket = false) {
  host = String(host ?? 'localhost').toLowerCase().replace(/^\[|\]$/g, '');
  if (!sendsDnsPacket && (host === 'localhost' || host === '::1' ||
      (net.isIPv4(host) && host.startsWith('127.')))) return;
  const message = `${operation}: ${host}`;
  fs.appendFileSync(process.env.EGRESS_LOG, `blocked ${message}\n`);
  throw new Error(`zero-egress: ${message}`);
}
function wrap(target, method, before) {
  const original = target[method];
  target[method] = function (...args) {
    before(...args);
    return Reflect.apply(original, this, args);
  };
}
for (const resolver of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const method of Object.keys(resolver)) {
    if (/^(?:lookup(?:Service)?|resolve\w*|reverse)$/.test(method) && typeof resolver[method] === 'function') {
      // c-ares sends a DNS packet even when asked about a loopback name.
      wrap(resolver, method, (host) => {
        // Numeric bind addresses are passed to getaddrinfo but never use a DNS resolver.
        if (method === 'lookup' && net.isIP(host)) return;
        check(host, `dns.${method}`, method !== 'lookup');
      });
    }
  }
}
function socketArgs(operation, supplied) {
  const [first, second, third] = Array.isArray(supplied[0]) ? supplied[0] : supplied;
  if (typeof first === 'object' && first !== null) {
    if (!first.path) check(first.host ?? first.hostname ?? first.servername, operation);
  } else if (typeof first === 'number' || /^\d+$/.test(first)) {
    const options = typeof second === 'object' ? second : third;
    if (typeof second === 'string') check(second, operation);
    if (options && !options.path) check(options.host ?? options.hostname ?? options.servername, operation);
  }
}
for (const [module, method, label] of [
  [net.Socket.prototype, 'connect', 'net.Socket.connect'], [net, 'connect', 'net.connect'],
  [net, 'createConnection', 'net.createConnection'], [require('node:tls'), 'connect', 'tls.connect'],
]) wrap(module, method, (...args) => socketArgs(label, args));
const udp = require('node:dgram').Socket.prototype;
wrap(udp, 'connect', (_, address) => check(typeof address === 'string' ? address : undefined, 'dgram.connect'));
wrap(udp, 'send', (...args) => {
  const address = typeof args[2] === 'number' ? args[4] : args[2];
  if (typeof address === 'string') check(address, 'dgram.send');
});

for (const scheme of ['http', 'https']) {
  const client = require(`node:${scheme}`);
  for (const method of ['request', 'get']) {
    wrap(client, method, (input, overrides) => {
      const options = typeof input === 'string' || input instanceof URL ? new URL(input) : input;
      if (!overrides?.socketPath && !options?.socketPath) {
        check(overrides?.hostname ?? overrides?.host ?? options?.hostname ?? options?.host, `${scheme}.${method}`);
      }
    });
  }
}
wrap(globalThis, 'fetch', (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol === 'http:' || url.protocol === 'https:') check(url.hostname, 'fetch');
});
syncBuiltinESMExports();
JS

cat > "$state/smoke.mjs" <<'JS'
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const [state, mode, executable, ...args] = process.argv.slice(2);
const managed = mode === 'managed';
const home = join(state, 'home');
const productHome = join(home, '.canicode-v2');
const workspace = join(state, 'workspace');
const log = join(state, 'egress.log');
const serverLog = join(state, 'server.log');
const env = {
  PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
  TMPDIR: state, CANICODE_HOME: productHome,
  NODE_OPTIONS: `--require ${JSON.stringify(join(state, 'guard.cjs'))}`, EGRESS_LOG: log,
};
await Promise.all([mkdir(home), mkdir(workspace)]);
const bind = managed ? ['--lan'] : ['--host', '127.0.0.1'];
const child = spawn(executable, [...args, 'serve', '--no-startup-pairing', ...bind, '--base-dir', productHome], {
  cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'],
});
const output = createWriteStream(serverLog);
child.stdout.pipe(output, { end: false });
child.stderr.pipe(output, { end: false });
const stopped = new Promise((resolve) => {
  child.once('error', resolve);
  child.once('close', (code, signal) => resolve(new Error(`server exited (${code ?? signal})`)));
});
let socket;
const cancel = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => cancel.abort(new Error(signal)));
}
async function stop() {
  socket?.close();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  await stopped;
  clearTimeout(timer);
  await new Promise((resolve) => output.end(resolve));
}
async function json(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(3000)]) });
  if (!response.ok) throw new Error(`${new URL(url).pathname}: HTTP ${response.status}: ${await response.text()}`);
  return response.json();
}
async function ready() {
  const deadline = Date.now() + 20000;
  let cause;
  do {
    cancel.signal.throwIfAborted();
    try {
      const { host, origin, privateNetworkOnly } = JSON.parse(
        await readFile(join(productHome, 'userdata', 'server.json'), 'utf8'),
      );
      const runtimeUrl = new URL(origin);
      if (runtimeUrl.protocol !== 'http:' || !runtimeUrl.port || runtimeUrl.hostname !== '127.0.0.1' ||
        host !== (managed ? '0.0.0.0' : '127.0.0.1') || Boolean(privateNetworkOnly) !== managed) {
        throw new Error(`unexpected runtime address for ${mode} server: ${host} (${origin})`);
      }
      const loopbackOrigin = runtimeUrl.origin;
      const descriptor = await json(`${loopbackOrigin}/.well-known/t3/environment`);
      if (!descriptor.environmentId || !descriptor.orchestrationProtocolVersion) throw new Error('invalid environment descriptor');
      return { origin: loopbackOrigin, version: descriptor.orchestrationProtocolVersion };
    } catch (error) {
      cause = error;
      await delay(100, undefined, { signal: cancel.signal });
    }
  } while (Date.now() < deadline);
  throw new Error(`readiness timed out: ${cause.message}`);
}
let request = 0;
function rpc(tag, payload) {
  const id = String(++request);
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(10000)]);
  return new Promise((resolve, reject) => {
    const done = (error, value) => {
      socket.removeEventListener('message', message);
      socket.removeEventListener('close', closed);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve(value);
    };
    const closed = () => done(new Error(`${tag}: socket closed`));
    const aborted = () => done(new Error(`${tag}: ${signal.reason}`));
    const message = ({ data }) => {
      let result;
      try { result = JSON.parse(data); }
      catch { done(new Error(`${tag}: malformed RPC response`)); return; }
      if (result._tag === 'Defect') { done(new Error(`${tag}: ${data}`)); return; }
      if (result._tag !== 'Exit' || String(result.requestId) !== id) return;
      if (result.exit._tag !== 'Success') done(new Error(`${tag}: ${JSON.stringify(result.exit)}`));
      else done(null, result.exit.value);
    };
    signal.throwIfAborted();
    socket.addEventListener('message', message);
    socket.addEventListener('close', closed);
    signal.addEventListener('abort', aborted);
    socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
  });
}
async function smoke() {
  const { origin, version } = await ready();
  console.log('zero-egress: readiness OK');
  const { stdout } = await promisify(execFile)(executable,
    [...args, 'auth', 'session', 'issue', '--token-only', '--base-dir', productHome],
    { cwd: workspace, env, timeout: 10000, signal: cancel.signal });
  const headers = { authorization: `Bearer ${stdout.trim()}`, 'content-type': 'application/json' };
  const post = (path, body) => json(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const { ticket } = await post('/api/auth/websocket-ticket');
  const url = new URL('/ws', origin);
  url.protocol = 'ws:';
  url.search = new URLSearchParams({ orchestrationProtocol: version, wsTicket: ticket });
  socket = new WebSocket(url);
  const handshake = AbortSignal.any([cancel.signal, AbortSignal.timeout(5000)]);
  await new Promise((resolve, reject) => {
    handshake.throwIfAborted();
    const abort = () => reject(new Error('WebSocket handshake aborted'));
    handshake.addEventListener('abort', abort, { once: true });
    socket.addEventListener('open', () => { handshake.removeEventListener('abort', abort); resolve(); }, { once: true });
    socket.addEventListener('error', () => { handshake.removeEventListener('abort', abort); reject(new Error('WebSocket handshake failed')); }, { once: true });
  });
  const config = await rpc('server.getConfig', {});
  if (!config.environment?.environmentId) throw new Error('server.getConfig: missing environment');
  console.log('zero-egress: server.getConfig OK');
  const projectId = randomUUID();
  const project = await post('/api/projects/mutate', {
    type: 'project.create', commandId: randomUUID(), projectId, title: 'Egress smoke', workspaceRoot: workspace,
  });
  if (project.id !== projectId) throw new Error('project.create: unexpected project id');
  await rpc('orchestration.dispatchCommand', {
    type: 'thread.create', commandId: randomUUID(), projectId, threadId: randomUUID(),
    title: 'Egress smoke', createdBy: 'user', creationSource: 'web',
    modelSelection: { instanceId: 'codex', model: 'gpt-5.2' },
    runtimeMode: 'approval-required', interactionMode: 'default', branch: null, worktreePath: null,
  });
  console.log('zero-egress: thread.create OK');
  const day = new Date().toISOString().slice(0, 10);
  const usage = await rpc('server.getUsageSummary', { sinceDay: day, untilDay: day, timeZone: 'UTC', awaitRefresh: true });
  if (!Array.isArray(usage.buckets)) throw new Error('server.getUsageSummary: missing buckets');
  console.log('zero-egress: server.getUsageSummary OK');
}
let failure;
try {
  await Promise.race([smoke(), stopped.then((error) => { throw error; })]);
} catch (error) {
  failure = error;
} finally {
  cancel.abort();
  await stop();
}
const events = (await readFile(log, 'utf8').catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return '';
})).split('\n');
const blocked = events.filter((line) => line.startsWith('blocked '));
if (failure || blocked.length || !events.includes(`preload ${child.pid}`)) {
  console.error(`zero-egress: FAIL${failure ? `: ${failure.message}` : ''}`);
  if (blocked.length) console.error(blocked.join('\n'));
  if (!events.includes(`preload ${child.pid}`)) console.error('server PID did not load network guard (launch Node directly or use an exec wrapper)');
  console.error((await readFile(serverLog, 'utf8')).trimEnd().split('\n').slice(-20).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`zero-egress: PASS (${mode}, 0 outbound Node attempts)`);
}
JS

for mode in loopback managed; do
  mkdir "$state/$mode"
  cp "$state/guard.cjs" "$state/$mode/"
  node "$state/smoke.mjs" "$state/$mode" "$mode" "${server[@]}" &
  runner=$!
  trap 'kill -TERM "$runner" 2>/dev/null || true; wait "$runner" || true; exit 130' INT
  trap 'kill -TERM "$runner" 2>/dev/null || true; wait "$runner" || true; exit 143' TERM
  wait "$runner"
done
