#!/usr/bin/env node
// How old is the cloudflared pin? (314-PINS) And does the CUDA pack fit the
// engine? (314-CUDA)
//
// LU fetches one fixed cloudflared release (src-tauri/src/commands/
// cloudflared_pin.rs). trycloudflare turns old clients away after a while,
// so the pin has to move with LU releases. This script reads the pinned
// version and its publish day and says how old the pin is.
//
//   node scripts/check-pin-age.mjs            warns above 45 days, exit 0
//   node scripts/check-pin-age.mjs --strict   exit 1 above 45 days (release)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const MAX_PIN_AGE_DAYS = 45;

/** Version and publish day as written in cloudflared_pin.rs. */
export function readCloudflaredPin(source) {
  const version = /CLOUDFLARED_VERSION: &str = "([^"]+)"/.exec(source)?.[1];
  const published = /CLOUDFLARED_PUBLISHED: &str = "(\d{4}-\d{2}-\d{2})"/.exec(source)?.[1];
  if (!version || !published) {
    throw new Error('cloudflared_pin.rs no longer names CLOUDFLARED_VERSION and CLOUDFLARED_PUBLISHED');
  }
  return { version, published };
}

/** Whole days between the publish day (UTC) and `now`. */
export function pinAgeDays(published, now = new Date()) {
  const day = Date.parse(`${published}T00:00:00Z`);
  if (Number.isNaN(day)) throw new Error(`not a date: ${published}`);
  return Math.floor((now.getTime() - day) / 86_400_000);
}

export function pinIsStale(published, now = new Date()) {
  return pinAgeDays(published, now) > MAX_PIN_AGE_DAYS;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const PIN_FILE = join(HERE, '..', 'src-tauri', 'src', 'commands', 'cloudflared_pin.rs');

// 314-CUDA: the CUDA pack (cuda_pack_pin.rs). NVIDIA does not turn old
// runtimes away, so its age is only reported. What does break is a module
// built from another llama.cpp commit than the engine: that is an error.
export const CUDA_PIN_FILE = join(HERE, '..', 'src-tauri', 'src', 'commands', 'cuda_pack_pin.rs');
export const BUILD_LLAMA = join(HERE, 'build-llama.sh');

/** CUDA version, its publish day, the module's llama.cpp commit and how many
 *  platforms have a built module, as written in cuda_pack_pin.rs. */
export function readCudaPackPin(source) {
  const cuda = /CUDA_VERSION: &str = "([^"]+)"/.exec(source)?.[1];
  const published = /CUDA_PUBLISHED: &str = "(\d{4}-\d{2}-\d{2})"/.exec(source)?.[1];
  const commit = /CUDA_PACK_LLAMA_COMMIT: &str = "([0-9a-f]{40})"/.exec(source)?.[1];
  if (!cuda || !published || !commit) {
    throw new Error('cuda_pack_pin.rs no longer names CUDA_VERSION, CUDA_PUBLISHED and CUDA_PACK_LLAMA_COMMIT');
  }
  const modules = (source.match(/^\s*module: Some\(/gm) || []).length;
  return { cuda, published, commit, modules };
}

/** LLAMA_COMMIT as build-llama.sh pins it. */
export function readLlamaCommit(script) {
  const commit = /^LLAMA_COMMIT="\$\{LLAMA_COMMIT:-([0-9a-f]{40})\}"/m.exec(script)?.[1];
  if (!commit) throw new Error('build-llama.sh no longer names LLAMA_COMMIT');
  return commit;
}

/** The sentence for a module pin that does not fit the engine, or null. */
export function cudaModuleMismatch(pin, llamaCommit) {
  if (pin.modules === 0 || pin.commit === llamaCommit) return null;
  return `the CUDA module is pinned for llama.cpp ${pin.commit.slice(0, 12)}, the engine builds ${llamaCommit.slice(0, 12)}: run engine-cuda-pack.yml again or set module to None`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { version, published } = readCloudflaredPin(readFileSync(PIN_FILE, 'utf8'));
  const age = pinAgeDays(published);
  const line = `cloudflared pin ${version}, published ${published}, ${age} days old (limit ${MAX_PIN_AGE_DAYS})`;
  if (age > MAX_PIN_AGE_DAYS) {
    console.warn(`${line}. Move the pin: see "Pins that move with a release" in CONTRIBUTING.md.`);
    if (process.argv.includes('--strict')) process.exit(1);
  } else {
    console.log(line);
  }
  const cudaPin = readCudaPackPin(readFileSync(CUDA_PIN_FILE, 'utf8'));
  console.log(
    `CUDA pack: CUDA ${cudaPin.cuda}, published ${cudaPin.published}, ${pinAgeDays(cudaPin.published)} days old (no limit); module built for ${cudaPin.modules} of 2 platforms`,
  );
  const mismatch = cudaModuleMismatch(cudaPin, readLlamaCommit(readFileSync(BUILD_LLAMA, 'utf8')));
  if (mismatch) {
    console.warn(`CUDA pack: ${mismatch}.`);
    if (process.argv.includes('--strict')) process.exit(1);
  }
}
