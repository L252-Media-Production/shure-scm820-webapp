#!/usr/bin/env node
// Root package.json is the single source of truth for the app version.
// Copies it into client/ and server/ package.json + package-lock.json.
//   node scripts/sync-version.mjs          → write
//   node scripts/sync-version.mjs --check  → exit 1 if anything is out of sync
//   node scripts/sync-version.mjs --check --tag v1.2.3 → also require tag == version
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FILES = ['client/package.json', 'client/package-lock.json', 'server/package.json', 'server/package-lock.json'];

const args = process.argv.slice(2);
const check = args.includes('--check');
const tagIdx = args.indexOf('--tag');
const tag = tagIdx !== -1 ? args[tagIdx + 1] : null;

const readJson = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
const version = readJson('package.json').version;
const problems = [];

if (!SEMVER.test(version)) problems.push(`root version "${version}" is not valid semver`);
if (tag && tag.replace(/^v/, '') !== version) problems.push(`tag ${tag} does not match root version ${version}`);

for (const rel of FILES) {
  const data = readJson(rel);
  const isLock = rel.endsWith('package-lock.json');
  const current = [data.version, ...(isLock ? [data.packages?.['']?.version] : [])];
  if (current.every((v) => v === version)) continue;
  if (check) {
    problems.push(`${rel} has version ${current.join(' / ')}, expected ${version}`);
    continue;
  }
  data.version = version;
  if (isLock && data.packages?.['']) data.packages[''].version = version;
  writeFileSync(path.join(ROOT, rel), JSON.stringify(data, null, 2) + '\n');
  console.log(`updated ${rel} → ${version}`);
}

if (problems.length) {
  for (const p of problems) console.error(`✗ ${p}`);
  process.exit(1);
}
if (check) console.log(`✓ version ${version} consistent${tag ? ` with tag ${tag}` : ''}`);
