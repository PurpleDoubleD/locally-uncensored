#!/usr/bin/env node
// How old is the cloudflared pin? (314-PINS)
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
}
