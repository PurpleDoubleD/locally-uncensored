// Wie die Website ihre Modellzahlen im Fliesstext schreibt. Gelesen von
// check-cloud-sales.mjs (gegen das Web-Repo, von Hand) und von
// src/lib/__tests__/site-numbers.test.ts (gegen docs/cloud-facts.json, in CI).
export const DATED_PAGE = /\/blog\/locally-uncensored-v?\d[^/]*\.html$/
// Einzeln gelesen am 19.12.2026, jede mit ihrem Grund. Eine neue Zahl auf
// derselben Seite faellt weiter auf: ausgenommen ist nur der genaue Wortlaut.
export const NOT_A_CATALOGUE_COUNT = new Map([
  // Die zehn Bildmodelle vom 07.09.2026, im Artikel einzeln aufgezaehlt.
  ['blog/flux-2-dev-vs-flux-dev-vs-schnell.html', ['ten image models']],
  ['blog/flux-2-online-without-gpu.html', ['10 hosted image models', 'ten image models']],
  // Drei lokale Videomodelle.
  ['blog/how-to-generate-ai-videos-locally.html', ['three video models']],
  ['llms-full.txt', ['three video models']],
  // Die Beta-Gruppe in der Auswahl, und die lokalen Videomodelle aus 2.5.9.
  ['blog/index.html', ['ten chat models', 'three video models']],
  ['blog/new-uncensored-chat-models-lu-cloud.html', ['ten chat models']],
])
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const countWords = new Map(ONES.map((word, n) => [word, n]))
TENS.forEach((word, i) => {
  countWords.set(word, (i + 2) * 10)
  for (let n = 1; n < 10; n += 1) countWords.set(`${word}-${ONES[n]}`, (i + 2) * 10 + n)
})
const N = `(\\d{1,3}|${[...countWords.keys()].sort((a, b) => b.length - a.length).join('|')})`
export const toNumber = (text) => (/^\d+$/.test(text) ? Number(text) : countWords.get(text.toLowerCase()))
/** Jede Form, in der eine Seite die Cloud-Modelle zaehlt, mit der erlaubten Zahl.
 *  n: chat, flash_hosted, flash_pro, open_image, open_video. */
export const countClaims = (n) => [
  ['chat models', new RegExp(`(?<![\\d.,-])\\b${N} (?:(?:hosted|supported|cloud|online|uncensored) )*(?:chat|text) models\\b`, 'gi'), () => [n.chat]],
  ['chat models', new RegExp(`(?:catalog(?:ue)? is|picker holds) ${N} models\\b`, 'gi'), () => [n.chat]],
  ['chat models', new RegExp(`(?<![\\d.,-])\\b${N} hosted models on every plan`, 'gi'), () => [n.chat]],
  ['Flash models', new RegExp(`(?<![\\d.,-])\\b${N} Flash (?:chat )?models\\b`, 'gi'), () => [n.flash_hosted, n.flash_pro]],
  ['Flash models on Hosted', new RegExp(`Hosted includes ${N} Flash`, 'gi'), () => [n.flash_hosted]],
  ['Flash models on Hosted', new RegExp(`\\b${N} on Hosted(?:,| and) (?:\\d+|\\w+) on Pro\\b`, 'gi'), () => [n.flash_hosted]],
  ['Flash models on Pro and Max', new RegExp(`(?:Pro and Max include|on Hosted(?:,| and)) ${N}\\b(?= on Pro|\\.)`, 'gi'), () => [n.flash_pro]],
  ['open image models', new RegExp(`(?<![\\d.,-])\\b${N} (?:(?:open|uncensored|hosted) )*image models\\b`, 'gi'), () => [n.open_image]],
  ['open video models', new RegExp(`(?<![\\d.,-])\\b${N} (?:(?:open|uncensored|hosted) )*(?:image-to-video|video) (?:models|endpoints)\\b`, 'gi'), () => [n.open_video]],
  ['open video models', new RegExp(`(?<!table )(?<![\\d.,-])\\b${N} uncensored models, (?:from a prompt|image-to-video)`, 'gi'), () => [n.open_video]],
]
// Nur Auszeichnung IM Satz faellt ersatzlos weg, jede andere trennt: sonst
// klebt eine Tabellenzelle am naechsten Satz. Attribute wie die Beschreibung
// im Seitenkopf und die FAQ-Daten sind Text, den Suchmaschinen zeigen.
export const readable = (raw) => {
  const heads = [...raw.matchAll(/<meta[^>]*\bcontent="([^"]*)"/g)].map((m) => m[1]).join('\n')
  return `${heads}\n${raw
    .replace(/<\/?(?:b|em|strong|span|a|i|code|small)\b[^>]*>/gi, '')
    .replace(/<[^>]*>/g, '\n')}`.replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ')
}
