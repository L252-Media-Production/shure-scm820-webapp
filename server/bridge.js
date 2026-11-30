import net from 'net';
import { EventEmitter } from 'events';
import debugLib from 'debug';
import { parse, serializeGet, serializeSet } from './parser.js';

const debug = debugLib('scm820:bridge');

const RECONNECT_DELAY_MS = 3000;
const CONNECT_TIMEOUT_MS = 5000;
const KEEPALIVE_DELAY_MS = 5000;
// A session the device closes this quickly without sending anything is treated as rejected
// (the SCM820 appears to allow only one control session at a time).
const EARLY_CLOSE_MS = 2000;
// While the same error repeats, log it again only every N attempts to avoid log spam
const REPEAT_LOG_EVERY = 20;

// Bridge states reported to clients via the 'state' event
export const BRIDGE_STATES = {
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  ERROR: 'error',
};

const ERROR_REASONS = {
  ECONNREFUSED: 'Connection refused – another client may be holding the session',
  SESSION_CLOSED: 'Connection closed by mixer – another client may be holding the session',
  ECONNRESET: 'Connection reset by mixer – another client may be holding the session',
  ETIMEDOUT: 'Mixer unreachable (connection timed out)',
  EHOSTUNREACH: 'Mixer unreachable (no route to host)',
  ENETUNREACH: 'Mixer unreachable (network unreachable)',
  EHOSTDOWN: 'Mixer unreachable (host is down)',
  ENOTFOUND: 'Mixer unreachable (host name not found)',
  EAI_AGAIN: 'Mixer unreachable (DNS lookup failed)',
};

export function describeBridgeError(code) {
  return ERROR_REASONS[code] || `Mixer unreachable (${code || 'unknown error'})`;
}

// High-frequency frames that would spam the terminal
function isNoisyFrame(raw) {
  return raw.startsWith('< SAMPLE') ||
    raw.includes('AUDIO_OUT_PEAK_LVL') ||
    raw.includes('AUDIO_IN_PEAK_LVL') ||
    raw.includes('METER_RATE');
}

export function createBridge(initialHost, initialPort) {
  let host = initialHost;
  let port = initialPort;
  const emitter = new EventEmitter();
  let socket = null;
  let buffer = '';
  let destroyed = false;
  let reconnectTimer = null;
  let lastErrorCode = null;
  let repeatCount = 0;
  let isConnected = false;
  let state = { state: BRIDGE_STATES.CONNECTING, host, port, code: null, reason: null };

  const target = () => `${host}:${port}`;

  function setState(next) {
    state = { host, port, code: null, reason: null, ...next };
    emitter.emit('state', state);
  }

  function reportError(code) {
    const reason = describeBridgeError(code);
    if (code !== lastErrorCode || repeatCount % REPEAT_LOG_EVERY === 0) {
      const suffix = repeatCount > 0 ? ` (attempt ${repeatCount + 1})` : '';
      console.warn(`[bridge] ${target()} ${code}: ${reason}${suffix} — retrying every ${RECONNECT_DELAY_MS / 1000}s`);
    }
    repeatCount = code === lastErrorCode ? repeatCount + 1 : 1;
    lastErrorCode = code;
    setState({ state: BRIDGE_STATES.ERROR, code, reason });
  }

  function connect() {
    if (destroyed) return;
    debug('Connecting to %s', target());
    if (lastErrorCode === null) console.log(`[bridge] Connecting to SCM820 at ${target()}`);
    setState({ state: BRIDGE_STATES.CONNECTING, code: lastErrorCode, reason: state.reason });

    const sock = new net.Socket();
    socket = sock;
    buffer = '';
    let connectedAt = 0;
    let bytesReceived = 0;
    let errorCode = null;

    sock.setEncoding('utf8');
    sock.setNoDelay(true);
    sock.setKeepAlive(true, KEEPALIVE_DELAY_MS);
    sock.setTimeout(CONNECT_TIMEOUT_MS);

    sock.on('timeout', () => {
      // Only used during connect — cleared once the connection is established
      if (connectedAt) return;
      const err = new Error(`Connect timeout after ${CONNECT_TIMEOUT_MS}ms`);
      err.code = 'ETIMEDOUT';
      sock.destroy(err);
    });

    sock.connect(port, host, () => {
      sock.setTimeout(0);
      connectedAt = Date.now();
      isConnected = true;
      if (lastErrorCode) console.log(`[bridge] Reconnected to SCM820 at ${target()}`);
      else console.log(`[bridge] Connected to SCM820 at ${target()}`);
      lastErrorCode = null;
      repeatCount = 0;
      setState({ state: BRIDGE_STATES.CONNECTED });
      emitter.emit('connected');
    });

    sock.on('data', (chunk) => {
      bytesReceived += chunk.length;
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('>')) !== -1) {
        const raw = buffer.slice(0, idx + 1).trim();
        buffer = buffer.slice(idx + 1);
        if (!raw) continue;
        debug('[← SCM820] %s', raw);
        if (!isNoisyFrame(raw)) console.log(`[← SCM820] ${raw}`);
        const msg = parse(raw);
        if (msg.type === 'UNKNOWN') {
          debug('Discarding unknown frame: %s', raw);
          continue;
        }
        emitter.emit(msg.type.toLowerCase(), msg);
      }
    });

    sock.on('error', (err) => {
      errorCode = err.code || 'EUNKNOWN';
      debug('TCP error: %s', err.message);
      emitter.emit('error', err);
    });

    sock.on('close', () => {
      if (socket !== sock) return; // superseded by reconnectTo()
      const wasConnected = connectedAt > 0;
      isConnected = false;
      if (wasConnected) {
        console.warn(`[bridge] Disconnected from SCM820 at ${target()}${errorCode ? ` (${errorCode})` : ''}`);
        emitter.emit('disconnected');
      }
      if (destroyed) return;

      const closedEarly = wasConnected && bytesReceived === 0 && Date.now() - connectedAt < EARLY_CLOSE_MS;
      if (errorCode) reportError(errorCode);
      else if (closedEarly) reportError('SESSION_CLOSED');
      else setState({ state: BRIDGE_STATES.CONNECTING });

      debug('Reconnecting in %dms', RECONNECT_DELAY_MS);
      reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS);
    });
  }

  function send(raw) {
    if (!socket || socket.destroyed || socket.connecting) {
      debug('Cannot send — not connected: %s', raw);
      return;
    }
    debug('[→ SCM820] %s', raw);
    if (!raw.includes('METER_RATE')) console.log(`[→ SCM820] ${raw}`);
    socket.write(raw + '\r\n');
  }

  function sendGet(channel, param) {
    send(serializeGet(channel, param));
  }

  function sendSet(channel, param, value) {
    send(serializeSet(channel, param, value));
  }

  // Close the session cleanly (FIN) so the device frees its single control slot,
  // then force-destroy shortly after in case the peer never acknowledges.
  function destroy() {
    destroyed = true;
    clearTimeout(reconnectTimer);
    if (!socket || socket.destroyed) return;
    console.log(`[bridge] Closing SCM820 session at ${target()}`);
    const sock = socket;
    sock.end();
    setTimeout(() => sock.destroy(), 500).unref();
  }

  // Change target host/port and reconnect immediately.
  function reconnectTo(newHost, newPort) {
    host = newHost;
    if (newPort !== undefined) port = newPort;
    lastErrorCode = null;
    repeatCount = 0;
    clearTimeout(reconnectTimer);
    const old = socket;
    socket = null;
    if (old && !old.destroyed) {
      old.end();
      old.destroy();
    }
    if (isConnected) {
      isConnected = false;
      console.log(`[bridge] Switching SCM820 target to ${target()}`);
      emitter.emit('disconnected');
    }
    connect();
  }

  connect();

  return {
    emitter, send, sendGet, sendSet, destroy, reconnectTo,
    get state() { return state; },
  };
}
