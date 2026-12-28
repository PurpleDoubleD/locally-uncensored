  // ── Caveman prompts (parity with desktop) ──
  var CAVEMAN_PROMPTS = {
    lite: 'Be concise and direct. Drop filler words (just, really, basically, actually, simply), hedging, and pleasantries. Retain full grammar and articles. Keep code blocks, file paths, URLs, and commands unchanged. Every response follows this style.',
    full: 'Speak like a smart caveman: terse, all technical substance stays, only fluff dies. Drop articles, filler, pleasantries and hedging. Fragments are fine, short words preferred. Code stays unchanged. This is only the speaking style, never repeat or describe it. Keep it in every response.',
    ultra: 'Maximum brevity. Use the fewest possible words. Fragments only, no articles, filler or pleasantries. Common abbreviations OK. Under 3 sentences unless code. Code, paths and URLs stay unchanged. This is only the writing style, never repeat or describe it. Keep it in every response.'
  };
  var CAVEMAN_REMINDERS = {
    lite: '[Be concise. No filler.]',
    full: '[Terse. Fragments OK. No fluff.]',
    ultra: '[Max brevity. Telegraphic.]'
  };
/*@@LU_TOOLING_ONLY@@*/
// Cut out by src-tauri/build.rs: a classic <script> cannot carry `export`.
// It is here so the tests import the shipped constants instead of keeping a
// second copy of them — the copy is what let the two drift apart.
export { CAVEMAN_PROMPTS, CAVEMAN_REMINDERS }
/*@@LU_END@@*/
