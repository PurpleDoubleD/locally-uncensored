// The one place the website's cloud numbers come from: docs/cloud-facts.json.
//
//   node scripts/site-numbers.mjs /absolute/path/to/web           compares
//   node scripts/site-numbers.mjs /absolute/path/to/web --write   writes the file
//
// The counts and prices are not read out of the source text. This runs the
// catalogue and price modules of the checkout you pass, so a retired model or a new price rule counts as it does
// there. No network, no build. src/lib/__tests__/site-numbers.test.ts then holds
// every page against the file, on every commit.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

const [root, flag] = process.argv.slice(2)
if (!root || !isAbsolute(root)) throw new Error('Pass the absolute web repository path')
const web = resolve(root, 'apps/web')
const inWeb = (url) => url?.startsWith(pathToFileURL(web).href)
registerHooks({
  resolve(name, context, next) {
    if (name === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true }
    const base = name.startsWith('@/') ? resolve(web, name.slice(2))
      : name.startsWith('.') && inWeb(context.parentURL) ? resolve(dirname(fileURLToPath(context.parentURL)), name) : null
    const file = base && ['', '.ts', '.tsx', '/index.ts'].map((end) => base + end).find((f) => /\.(tsx?|json)$/.test(f) && existsSync(f))
    return file ? { url: pathToFileURL(file).href, shortCircuit: true } : next(name, context)
  },
  load(url, context, next) {
    if (!inWeb(url)) return next(url, context)
    const text = readFileSync(fileURLToPath(url), 'utf8')
    const source = url.endsWith('.json') ? `export default ${text}`
      : ts.transpileModule(text, { compilerOptions: { module: 'ESNext', target: 'ES2023', jsx: 'react-jsx' } }).outputText
    return { format: 'module', source, shortCircuit: true }
  },
})
const load = (path) => import(pathToFileURL(resolve(web, path)).href)
const { offeredCatalog, flashModelsForTier } = await load('lib/chat/tier-models.ts')
const { mediaCredits } = await load('lib/billing/credits.ts')
const { CLOUD_MODELS } = await load('lib/render/cloud-models.ts')
const { STUDIO_MODELS, studioBaseCredits } = await load('lib/render/studio-catalog.ts')

// Counting rule of 22.09.2026 (src/lib/cloud-pitch.ts): open, picked by the
// customer, no second name of a model already counted, no tool that extends a clip.
const open = (kind) => new Set([
  ...CLOUD_MODELS.filter((m) => m.adult && m.kind === kind && !m.ops).map((m) => m.id),
  ...Object.entries(STUDIO_MODELS)
    .filter(([id, m]) => m.adult && !m.fewFilters && m.kind === kind && !m.sourceModel && !id.endsWith('-extend'))
    .map(([id]) => id),
]).size
const docs = fileURLToPath(new URL('../docs/', import.meta.url))
const page = new JSDOM(readFileSync(`${docs}pricing/index.html`, 'utf8')).window.document
const ids = (key) => [...page.querySelectorAll(`[data-${key}]`)].map((el) => el.getAttribute(`data-${key}`))
const kindOf = (id) => (CLOUD_MODELS.find((m) => m.id === id) ?? STUDIO_MODELS[id])?.kind
const credits = {}
for (const id of [...new Set([...ids('open-model-id'), ...ids('studio-model-id')])].sort()) {
  const kind = kindOf(id)
  if (!kind) throw new Error(`docs/pricing/index.html: ${id} is not in the cloud catalogue any more`)
  credits[id] = STUDIO_MODELS[id] ? studioBaseCredits(id) : mediaCredits(kind, id, 5)
}
const flash = Object.fromEntries(['hosted', 'hosted-pro', 'hosted-max'].map((tier) => [tier, flashModelsForTier(tier).map((m) => m.id)]))
const seedance = STUDIO_MODELS['seedance-2.6-t2v'].price.rates
const truth = {
  counts: { chat: offeredCatalog().length, open_image: open('image'), open_video: open('video') },
  chat_model_ids: offeredCatalog().map((m) => m.id).sort(),
  credits_per_run: credits,
  seedance_2_6_clip_credits: Object.fromEntries([4, 5, 10, 30].map((s) =>
    [s, ['720p', '1080p', '4k'].map((size) => Math.ceil(seedance[`${size}/${s}`] * 1e5 - 1e-8))])),
  flash_models_by_tier: Object.fromEntries(Object.entries(flash).map(([tier, list]) => [tier, list.length])),
  included_flash_models: flash,
}

const path = `${docs}cloud-facts.json`
const facts = JSON.parse(readFileSync(path, 'utf8'))
const sorted = (value) => JSON.stringify(value, (_, v) => (Array.isArray(v) && typeof v[0] === 'string' ? [...v].sort() : v))
const drift = []
for (const [key, value] of Object.entries(truth)) {
  if (Array.isArray(value)) { if (sorted(facts[key]) !== sorted(value)) drift.push(key) } else {
    for (const name of new Set([...Object.keys(value), ...Object.keys(facts[key] ?? {})])) {
      if (sorted(facts[key]?.[name]) !== sorted(value[name])) drift.push(`${key} ${name}: ${JSON.stringify(facts[key]?.[name])}, the cloud says ${JSON.stringify(value[name])}`)
    }
  }
}
if (flag === '--write' && drift.length) {
  const { models, ...head } = facts
  writeFileSync(path, `${JSON.stringify({ ...head, ...truth, updated: new Date().toISOString().slice(0, 10), models }, null, 2)}\n`)
  console.log(`docs/cloud-facts.json written, ${drift.length} change(s). Now run src/lib/__tests__/site-numbers.test.ts.`)
} else if (drift.length) {
  console.error(`docs/cloud-facts.json: ${drift.length} drift(s)\n${drift.join('\n')}`)
  process.exitCode = 1
} else console.log(`docs/cloud-facts.json matches the cloud: ${truth.counts.chat} chat, ${truth.counts.open_image} open image and ${truth.counts.open_video} open video models, ${Object.keys(credits).length} prices.`)
