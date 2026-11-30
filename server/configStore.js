import fs from 'fs';
import path from 'path';
import net from 'net';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Docker sets CONFIG_PATH=/data/config.json (named volume); locally it lives next to the server.
export const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'config.json');

const MAX_HOSTNAME_LENGTH = 253;
const HOSTNAME_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i;
const IPV4_LIKE = /^[\d.]+$/;

// Accepts an IPv4/IPv6 literal or an RFC 1123 hostname. Returns the trimmed host or null.
export function normalizeHost(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim();
  if (!host) return null;
  if (net.isIP(host)) return host;
  // Bracketed IPv6 literal, e.g. [fe80::1]
  const bracketed = host.match(/^\[(.+)\]$/);
  if (bracketed && net.isIPv6(bracketed[1])) return bracketed[1];
  // Digits and dots only but not a valid IPv4 (e.g. 192.168.1.300) — reject rather than resolve
  if (IPV4_LIKE.test(host)) return null;
  if (host.length > MAX_HOSTNAME_LENGTH) return null;
  const labels = host.replace(/\.$/, '').split('.');
  return labels.every((l) => HOSTNAME_LABEL.test(l)) ? host : null;
}

export function loadConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { host: normalizeHost(data.host) };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[config] Could not read ${CONFIG_PATH}: ${err.message}`);
    return { host: null };
  }
}

// Write atomically (temp file + rename) so a crash never leaves a half-written file.
export function saveConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(tmp, CONFIG_PATH);
}

export function clearConfig() {
  try {
    fs.unlinkSync(CONFIG_PATH);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}
