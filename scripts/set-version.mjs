#!/usr/bin/env node
// Sets the release version in every file that carries it. Commit the result, then tag it as vX.Y.Z.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('Usage: node scripts/set-version.mjs X.Y.Z');
  process.exit(1);
}
const file = path => fileURLToPath(new URL('../' + path, import.meta.url));
const replace = (path, pattern, line) => {
  const text = readFileSync(file(path), 'utf8');
  if (!pattern.test(text)) throw new Error('No version found in ' + path);
  writeFileSync(file(path), text.replace(pattern, line));
};
replace('package.json', /^  "version": "[^"]*",$/m, `  "version": "${version}",`);
replace('desktop/src-tauri/tauri.conf.json', /^  "version": "[^"]*",$/m, `  "version": "${version}",`);
replace('desktop/src-tauri/Cargo.toml', /^version = "[^"]*"$/m, `version = "${version}"`);
console.log(`Set version ${version}. Commit, then: git tag v${version} && git push origin v${version}`);
