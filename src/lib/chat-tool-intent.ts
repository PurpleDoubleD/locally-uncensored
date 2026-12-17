/**
 * Curated tools in PLAIN chat (2026-06-11: "web search web fetch file
 * write und image und video mcp sollen auch im normalen chat funktionieren").
 *
 * Plain chat should be able to reach a small, fixed set of capabilities WITHOUT
 * the user flipping the full Agent toggle. Rather than expose every agent tool
 * on every message (which degrades pure conversation and over-triggers small
 * models), we detect when a message clearly needs one of these five
 * capabilities and route just that turn through the agent executor with a
 * curated allow-list + a chat-style prompt. Everything else stays on the fast
 * plain-chat path, untouched.
 *
 * The detector is intentionally capability-specific: a greeting, an
 * explanation request, or normal Q&A must NOT match (otherwise every message
 * would route through the tool loop). It errs toward the concrete signals a
 * user gives when they actually want a web lookup, a file written, or an
 * image/video made — in both English and German. A message in any other
 * language carries the tools and the model decides (detectorReads, GH #224).
 */

/** The exact tools surfaced in plain chat. Order is irrelevant. */
export const CHAT_TOOLS = [
  'web_research',
  'web_search',
  'web_fetch',
  'file_write',
  'image_generate',
  'video_generate',
] as const

export type ChatToolCapability = 'image' | 'video' | 'web' | 'file'

/**
 * Umlaute und Eszett auf ihre Ersatzschreibung bringen, BEVOR irgendein Muster
 * greift (Persona-Lauf B3, 03.09.2026).
 *
 * Zwei Gruende. Erstens tippen viele Leute deutsch ohne Umlaute, aus Gewohnheit
 * oder auf einer Tastatur ohne sie; die Persona tippte "woertlich" und
 * "Ueberschrift", und wer so tippt, tippt ueberall so. Ein Muster, das auf
 * "oeffne" oder "gemaelde" in Umlautschreibung besteht, verfehlt dann jede
 * einzelne Stelle. Zweitens, und schlimmer: eine Wortgrenze vor einem Umlaut
 * greift in JavaScript nie, weil Umlaute keine Wortzeichen sind. Das alte
 * Muster fuer "oeffne" stand mit Wortgrenze davor und war damit toter
 * Buchstabe, auch bei korrekter Schreibung. Deshalb wird EINMAL zentral
 * normalisiert und jedes Muster unten in der Ersatzschreibung gefuehrt;
 * "oeffne" in beiden Schreibweisen laeuft danach durch dieselbe Zeile.
 */
export function entumlauten(s: string): string {
  return s
    .replace(/\u00e4/g, 'ae')
    .replace(/\u00f6/g, 'oe')
    .replace(/\u00fc/g, 'ue')
    .replace(/\u00df/g, 'ss')
}

const lower = (s: string) => entumlauten((s || '').toLowerCase())

// A bare URL or an explicit "open/read this page" → web_fetch territory.
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+|\b[a-z0-9-]+\.(com|org|net|io|dev|ai|de|co|gov|edu|app|news)\b(\/\S*)?/i
//
// Die deutsche Verbliste kannte lange nur oeffne/lies/fasse/ruf...auf, und die
// URL-Regel darunter fuehrte eine zweite, kuerzere Kopie davon. Eine Persona
// tippte am 03.09.2026 zweimal "Hol bitte die Seite ..." und bekam beide Male
// gar kein tools-Feld im Payload, waehrend derselbe Satz auf Englisch sauber
// lief. Das Verb, das man am ehesten tippt, fehlte schlicht in beiden Listen.
// Der Wortstamm steht deshalb jetzt an genau einer Stelle und wird unten
// zweimal verwendet, sonst waechst die eine Liste und die andere nicht mit.
const WEB_ZUGRIFF_VERBEN =
  'open|read|fetch|scrape|summari[sz]e|get|visit|check|' +
  // Trennbare Verben: im Deutschen steht die Vorsilbe am Satzende ("Ruf die
  // Webseite example.com AUF"), das alte Muster verlangte sie direkt hinter
  // dem Verb und traf damit nur unnatuerliche Saetze.
  'oeffne|lies|lese|fasse|zusammenfass\\w*|ruf(e|st|t)?|auf-?ruf\\w*|hol(e|st|t)?|abruf\\w*|' +
  'besuch(e|st|t)?|lad(e|est)?|zeig(e|st)?|schau|guck|sieh|ansehen|anschauen'
const FETCH_VERB_RE = new RegExp(
  `\\b(${WEB_ZUGRIFF_VERBEN})\\b[^.?!]*\\b(page|site|website|link|url|article|seite|webseite|artikel)\\b`,
  'i',
)
/** Derselbe Verbstamm, aber neben einer echten URL. Da braucht es kein Substantiv. */
const URL_VERB_RE = new RegExp(`\\b(${WEB_ZUGRIFF_VERBEN})\\b`, 'i')

// Search intent: explicit search verbs, or a freshness/lookup signal that a
// model cannot answer reliably from training memory.
// The German "such" only with a German word behind it: the English "such"
// ("such tools", "such as") routed every such sentence to the web tools
// (review 02.12.2026). "suche" and "suchen" are German only.
const SEARCH_VERB_RE = /\b(search|google|look\s*up|web\s*search|search\s+the\s+web|such(?=\s+(im|ins|in|nach|mir|uns|bitte|mal|online|das|die|der|den|dem|ein\w*|fuer|ueber|auf|bei|zu|noch|doch|schnell|kurz)\b)|suche|suchen|google(n|st)?|recherchier\w*|nachschlagen|find\s+(online|on\s+the\s+web))\b/i
// Freshness only triggers a search when it modifies a lookup-ish noun — bare
// "today"/"now" in conversational phrasing ("how are you today") must not.
const FRESHNESS_RE = /\b(latest|newest|current(ly)?|today'?s?|tonight|right\s+now|recent(ly)?|breaking|in\s+20\d\d|as\s+of\s+(today|now)|aktuell\w*|neueste\w*|heutige\w*)\b/i
const FRESH_TOPIC_RE = /\b(version|release|update|news|results?|winner|champion|election|launch|price|prices|stock|standings|score|scores|ranking|patch|driver(s)?|model(s)?|treiber)\b/i
// Die Substantivliste oben kennt Seite, Webseite und Artikel, also das
// EINZELNE Dokument. Sie kannte kein einziges Wort fuer das Internet selbst.
// Genau so tippen Kunden aber, wenn sie keine bestimmte Adresse im Kopf haben:
// "schau im Netz nach", "hol mir das aus dem Internet", "schau online nach".
// Alle drei liefen ins Leere, das Modell bekam kein tools-Feld und erfand die
// Antwort, statt zu suchen. Belegt am 03.09.2026 an fuenf von fuenf Versuchen.
//
// Die Praeposition ist Absicht: sie trennt das Ziel vom Thema. "Schau im Netz
// nach" meint das Internet, "erklaer mir den Unterschied zwischen Netz und
// Graph" meint es nicht.
const NETZ_ZIEL_RE = /\b(im|ins|aus\s+dem|beim|uebers|ueber\s+das)\s+(netz|internet|web)\b|\bonline\b/i
// Nachschlagende Verben. Zusammengeschriebene Formen brauchen einen eigenen
// Eintrag, weil die Wortgrenze "schau" in "nachschauen" nicht findet.
const NETZ_VERB_RE = /\b(nach-?schau\w*|nach-?seh\w*|nach-?guck\w*|nach-?les\w*|schau(e|st)?|guck(e|st)?|sieh|such(e|en|st)?|hol(e|st|t)?|find(e|en|est)?|recherchier\w*|pruef(e|en|st)?|check(e|en)?|look|search|find)\b/i
// "research" as a request (Mac 3.1.4, 02.12.2026). `search` above needs its
// own word boundary, so "research" never matched, and "do a deep research to
// that topic" went out as a plain chat without tools: the model wrote the
// call as text and the answer came out empty. Only the forms that ASK for a
// lookup count. The noun in a normal sentence ("my research paper is about
// ...", "research shows that ...") stays a plain chat.
// "research" followed by these is the noun in a sentence, not an order.
const NOT_THE_NOUN = '(?!\\s+(is|was|are|were|shows?|showed|suggests?|paper|papers|project|projects|proposal|question|questions|group|team|field|area|interests?|assistant|position|grant)\\b)'
// At the start of a sentence the noun also leads into its subject or its
// verb: "Research on this is thin", "Research into bees has ...". Only there,
// so "do some research on cats" still routes (review 02.12.2026).
const NOT_THE_NOUN_AT_START = '(?!\\s+(on|in|into|of|from|by|at|and|or|has|have|had|says|said|finds|found|indicates|tells|means)\\b)'
const RESEARCH_ASK_RE = new RegExp([
  // "deep research", "deep search", "tiefe Recherche". Not "deep dive": that
  // is as often a function or a file as a topic on the web (review 02.12.2026).
  '\\bdeep[\\s-]*(research|search)\\b',
  '\\btief\\w*\\s+recherche\\b',
  // "do a (deep|normal|quick) research", "do some research", "run more research"
  '\\b(do|run|make|start|conduct|perform)\\s+(a|an|some|more|the|another|one)\\b[^.?!]{0,30}\\bresearch\\b' + NOT_THE_NOUN,
  // "research this", "research that topic", "research it for me"
  '\\bresearch\\s+(this|that|it|these|those)\\b',
  // an order at the start or after a request phrase: "Research the best ...",
  // "please research ...", "can you research ..."
  '(^|[.!?:]\\s*|\\b(please|pls|can\\s+you|could\\s+you|would\\s+you|go\\s+and|go)\\s+)research\\b' + NOT_THE_NOUN + NOT_THE_NOUN_AT_START,
  // the tool by name (Mac 3.1.4, new chat: "Research Tool"): "research tool",
  // "the web search tool", "use the browser tool", "das Recherche-Werkzeug"
  // "such" only before the German word: the English "such tools" is no tool
  // (review 02.12.2026).
  '\\b(research|search|web|browser|browsing|internet|recherche)[\\s-]*(tools?|werkzeug\\w*)\\b',
  '\\bsuch[\\s-]*werkzeug\\w*\\b',
  // German noun with an order verb: "mach eine Recherche", "starte eine Recherche"
  '\\b(mach|mache|machst|starte|start|fuehr\\w*)\\b[^.?!]{0,30}\\brecherche\\b',
].join('|'), 'i')
// GH #294: "When did Dolly Parton die" matched nothing above and went out
// without tools, so a 9B model answered from its training data, which ends
// before the answer. Facts that change with time: whether someone is alive
// and since when not, how old someone is, who holds an office now. The
// English "die" only in a question about a death ("when did X die"), never
// the German article; "is X dead" not for a thing someone owns ("is my
// battery dead").
const NOT_A_THING = '(?!(my|the|your|our|this|that|it|its|his|her|their|a|an|mein\\w*|dein\\w*|unser\\w*|der|die|das|den|dem|ein\\w*|es)\\b)'
const PERSON_STATE_RE = new RegExp([
  '\\b(when|what\\s+year)\\s+did\\s+.{1,60}?\\s+(die|pass\\s+away)\\b',
  `\\b(how|where)\\s+did\\s+${NOT_A_THING}.{1,60}?\\s+(die|pass\\s+away)\\b`,
  `^\\s*did\\s+${NOT_A_THING}.{1,60}?\\s+(die|pass\\s+away)\\b`,
  `\\b(has|have)\\s+${NOT_A_THING}.{1,60}?\\s+(died|passed\\s+away)\\b`,
  `^\\s*(is|was|are)\\s+${NOT_A_THING}.{1,60}?\\s+(still\\s+alive|still\\s+living|alive|dead)\\b`,
  '\\b(cause\\s+of\\s+death|date\\s+of\\s+death|death\\s+date)\\b',
  `\\bhow\\s+old\\s+is\\s+${NOT_A_THING}`,
  // Deutsch: "wann ist X gestorben", "wann starb X", "lebt X noch", "ist X tot"
  '\\b(wann|wie|wo|woran)\\s+(starb|verstarb)\\b',
  '\\b(wann|wie|wo|woran)\\s+ist\\s+.{1,60}?\\b(gestorben|verstorben)\\b',
  `^\\s*(ist|sind)\\s+${NOT_A_THING}.{1,60}?\\s+(gestorben|verstorben|tot|noch\\s+am\\s+leben)\\b`,
  `^\\s*lebt\\s+${NOT_A_THING}.{1,60}?\\s+noch\\b`,
  `\\bwie\\s+alt\\s+ist\\s+${NOT_A_THING}`,
].join('|'), 'i')
// Who holds an office now. "who was the first president" is history and stays.
const OFFICE_HOLDER_RE = /\b(who\s+is|who'?s|who\s+are)\s+(the\s+)?(current\s+|new\s+|present\s+|sitting\s+)?(president|vice\s+president|prime\s+minister|chancellor|ceo|pope|king|queen|mayor|governor|head\s+coach|coach|world\s+champion|champions?)\b|\bwer\s+ist\s+(der\s+|die\s+)?(aktuelle\w*\s+|neue\w*\s+|derzeitige\w*\s+|jetzige\w*\s+)?(praesident\w*|bundespraesident\w*|kanzler\w*|bundeskanzler\w*|ministerpraesident\w*|papst|koenig\w*|buergermeister\w*|ceo|trainer\w*|weltmeister\w*)\b/i

const LOOKUP_TOPIC_RE = /\b(weather|temperature|forecast|price\s+of|stock\s+price|exchange\s+rate|who\s+won|who\s+is\s+winning|standings|release\s+date|wetter|preis\s+von|kurs\s+von|wer\s+hat\s+gewonnen|wechselkurs)\b/i

// Verbs that inherently mean "make an image" even without a media noun
// ("draw a cat", "zeichne eine Blume").
// "mal" ohne Endung ist im Deutschen meistens gar kein Verb, sondern die
// Partikel: "erklaer mir mal", "sag mal", "schau mal", "warte mal". Als
// Malen-Befehl zaehlt es deshalb nur am SATZANFANG, wo es wirklich Befehlsform
// ist ("Mal eine Blume"). Vorher kaperte jede beilaeufige deutsche Frage die
// Bildgenerierung, und ein Fehlalarm ist teuer: der Zug laeuft dann durch den
// Werkzeug-Ausfuehrer, woran sich kleine Modelle nachweislich verschlucken.
// "Mal mir ein Bild" bleibt auch mitten im Satz erkannt, das faengt die
// Verb-plus-Substantiv-Regel darunter.
const INHERENT_IMAGE_VERB_RE = /\b(draw|sketch|paint|illustrate|mal(e|en)|zeichne(n|st)?|skizzier\w*)\b|^\s*mal\b/i

// Image / video creation: a creation verb co-occurring with a media noun.
const CREATE_VERB_RE = /\b(draw|sketch|paint|generate|create|make|render|design|give\s+me|show\s+me|produce|turn|convert|mal(e|en)?|zeichne|erstell(e|en)?|generier(e|en)?|mach(e|en)?|gib\s+mir|zeig(e|en)?\s+mir|entwirf|produzier(e|en)?|verwandle|wandle)\b/i
const IMAGE_NOUN_RE = /\b(image|picture|pic|photo(graph)?|drawing|art(work)?|illustration|portrait|wallpaper|logo|icon|render|painting|bild(er)?|foto(s)?|grafik(en)?|zeichnung(en)?|gemaelde|portraet|illustration(en)?)\b/i
const VIDEO_NOUN_RE = /\b(video|clip|animation|movie|gif|film|animier\w*|animate)\b/i
const ANIMATE_RE = /\banimate\b[^.?!]*\b(image|picture|photo|it|this|that)\b|\banimier\w*\b[^.?!]*\b(bild|foto|es|das)\b/i

// File creation: a write/save verb co-occurring with a file noun or an explicit
// filename + extension.
const FILE_VERB_RE = /\b(write|save|create|generate|put|export|dump|store|schreib(e|en)?|speicher(e|n|st)?|erstell(e|en)?|leg\w*\s+an|exportier(e|en)?|sichere)\b/i
const FILE_NOUN_RE = /\b(a\s+|an\s+|the\s+|eine?\s+|die\s+)?(file|files|datei(en)?|textfile|text\s+file|markdown|csv|json\s+file)\b/i
const FILENAME_RE = /\b[\w.-]+\.(txt|md|markdown|html?|css|js|ts|json|csv|xml|yaml|yml|py|sh|rs|toml|ini|log|svg|sql)\b/i
const SAVE_TO_FILE_RE = /\b(save|write|export|dump|speicher\w*|schreib\w*)\b[^.?!]*\b(to|into|as|in)\b[^.?!]*\b(file|datei|disk|\.\w{1,5})\b/i

// A file name the user only MENTIONS as text is not a file to write. The 3.0.4
// box run sent "Write two short sentences. Put the file name `notes.md` in
// backticks and the word **important** in bold." with Agent off and got a
// file_write approval card. Two shapes are text, not targets: "the file name
// X" / "der Dateiname X", and "X in backticks / in bold / as code".
const NAMED_AS_TEXT_RE = /\b(the\s+|der\s+|den\s+)?(file\s*name|dateiname[n]?)\s+[`'"]?[\w.-]+[`'"]?/gi
const FORMATTED_AS_TEXT_RE = /[`'"]?[\w.-]+\.\w{1,8}[`'"]?\s+(in|as|als)\s+(backticks?|bold|italics?|quotes|(inline\s+)?code|fett|kursiv)\b/gi
function withoutMentionedNames(t: string): string {
  return t.replace(NAMED_AS_TEXT_RE, ' ').replace(FORMATTED_AS_TEXT_RE, ' ')
}

/**
 * Returns the capability a plain-chat message is asking for, or null if the
 * message is ordinary conversation that should stay on the plain path.
 * `hasImages` is true when the user attached an image — slightly biases the
 * media branch toward video (animate-this-image) but is not required.
 */
export function detectChatToolCapability(text: string, hasImages = false): ChatToolCapability | null {
  const t = lower(text).trim()
  if (!t) return null

  // VIDEO first (a video request often also contains an image-ish noun like
  // "animate this picture into a video"; resolving video first avoids
  // misrouting those to image generation).
  if (CREATE_VERB_RE.test(t) && VIDEO_NOUN_RE.test(t)) return 'video'
  if (ANIMATE_RE.test(t)) return 'video'
  if (hasImages && /\b(animate|animier\w*|bring\s+to\s+life|make\s+it\s+move|in\s+ein\s+video)\b/i.test(t)) return 'video'

  // IMAGE
  if (CREATE_VERB_RE.test(t) && IMAGE_NOUN_RE.test(t)) return 'image'
  if (INHERENT_IMAGE_VERB_RE.test(t)) return 'image'

  // FILE WRITE
  const f = withoutMentionedNames(t)
  if (FILENAME_RE.test(f) && FILE_VERB_RE.test(f)) return 'file'
  if (SAVE_TO_FILE_RE.test(f)) return 'file'
  if (FILE_VERB_RE.test(f) && FILE_NOUN_RE.test(f)) return 'file'

  // WEB FETCH (explicit page/url) — before generic search so a URL routes to
  // fetch, not search.
  if (FETCH_VERB_RE.test(t)) return 'web'
  if (URL_RE.test(t) && URL_VERB_RE.test(t)) return 'web'

  // WEB SEARCH
  if (SEARCH_VERB_RE.test(t)) return 'web'
  if (RESEARCH_ASK_RE.test(t)) return 'web'
  if (LOOKUP_TOPIC_RE.test(t)) return 'web'
  // Ein Netz-Wort plus ein nachschlagendes Verb ist eine Recherche, auch ohne
  // Suchverb und ohne Adresse.
  if (NETZ_ZIEL_RE.test(t) && NETZ_VERB_RE.test(t)) return 'web'
  // Freshness only counts when it actually modifies a lookup-ish topic, so
  // "what is the latest python version" routes but "how are you today" does not.
  if (FRESHNESS_RE.test(t) && FRESH_TOPIC_RE.test(t)) return 'web'
  if (PERSON_STATE_RE.test(t) || OFFICE_HOLDER_RE.test(t)) return 'web'

  return null
}

/**
 * GH #294: a question whose answer changes with time, so a model cannot hold
 * it from its training: a death or whether someone lives, an age, who holds
 * an office now, a result, a price, the weather, the latest of something.
 * The router sends it to the web tools; when the model answers it without a
 * search all the same, the loop searches it (lib/explicit-search.ts).
 */
export function isTimeSensitiveQuestion(text: string): boolean {
  const t = lower(text).trim()
  if (!t) return false
  return LOOKUP_TOPIC_RE.test(t)
    || (FRESHNESS_RE.test(t) && FRESH_TOPIC_RE.test(t))
    || PERSON_STATE_RE.test(t)
    || OFFICE_HOLDER_RE.test(t)
}

// A message that talks about tools but did not route (Mac 3.1.4, 02.12.2026:
// "Research Tool" three times in a new chat, and three times the model said
// LU has no research tool, no browser, "nothing at all"). The plain chat
// sends no tool list, and nothing told the model that tools exist. For this
// one turn a short note says so, and how the user starts one. Only on a
// message that mentions them, so an ordinary chat stays as it was.
//
// Review 02.12.2026: the first pattern took every "web", "online", "tools"
// and "research" ("write me a web app", "which tools do I need to fix a
// bike", "my research paper"). Now only a message that asks the MODEL about
// its tools or to go online gets the note; in doubt none.
const TOOL_TALK_RE = new RegExp([
  // "do you have tools", "can you use the internet", "could you open a browser"
  String.raw`\b(do|did|can|could|would|will|wont|won't|dont|don't|cant|can't)\s+you\s+(have|use|got|access|run|call|open|search|go)\b[^.?!\n]{0,30}\b(tools?|werkzeug\w*|browser|internet|online|web)\b`,
  // "can you browse", "can you go online", "can you search the web"
  String.raw`\b(can|could|would|will)\s+you\s+(browse|go\s+online|search\s+online|search\s+the\s+(web|internet))\b`,
  // "which tools do you have", "what tools can you use"
  String.raw`\b(which|what|any)\s+(tools?|werkzeug\w*)\s+(do|can|did)\s+you\s+(have|use|got|access)\b`,
  // "your tools", "your own browser", "LU's browser"
  String.raw`\b(your|lu'?s?)\s+(own\s+)?(tools?|browser|internet\s+access|web\s+access)\b`,
  // "go online and check"
  String.raw`\b(go|gehe?|geh)\s+online\b`,
  // German: "hast du ein Werkzeug", "kannst du ins Internet", "deine Werkzeuge"
  String.raw`\b(hast|kannst|nutzt|nutze|benutze|verwende|haettest|koenntest)\s+du\b[^.?!\n]{0,30}\b(werkzeug\w*|tools?|browser|internet)\b`,
  String.raw`\bdein\w*\s+(eigene\w*\s+)?(werkzeug\w*|tools?|browser)\b`,
].join('|'), 'i')

export const NO_TOOL_RAN_NOTE =
  'This chat has tools: web search and reading web pages run when a message plainly asks for them, for example "search the web for ...", and with Agent switched on many more run, LU\'s own browser among them. None ran for this message. Do not say you have no tools; if the user wants one, tell them how to start it.'

/** The note for a plain chat turn that talks about tools, or null. */
export function noToolRanNote(text: string): string | null {
  return TOOL_TALK_RE.test(lower(text)) ? NO_TOOL_RAN_NOTE : null
}

/** Convenience boolean wrapper for the router in useChat. */
export function detectChatToolIntent(text: string, hasImages = false): boolean {
  return detectChatToolCapability(text, hasImages) !== null
}

// ── Context-aware media continuation (2026-06-20) ────────────────
//
// The single-message detector above is blind to conversation context: once a
// media task is underway, the natural FOLLOW-UPS a user types carry no
// verb+noun and so DON'T match — "ok go", "2 seconds just zoom in", "nochmal
// neu", "ok generiere jetzt". Those then fell through to the plain chat path
// where the image/video tool isn't available, so the model either reasoned in
// circles ("plan stuck in thinking") or wrote a confident "(generating…)" lie
// and produced nothing. The helpers below let the router recognise such a
// follow-up AS a continuation of the in-progress media task and route it (with
// the original generation's args) back through the tool executor.

// Praise / thanks / explicit stop — these END a media exchange and must NEVER
// be treated as "do it again".
const CONT_EXIT_RE = /\b(thanks|thank\s*you|danke|thx|bye|tschuess|cool|nice|great|super|perfekt|perfect|stop|stopp|cancel|abbrechen|nevermind|egal|vergiss\s+es)\b/i

// STRONG signals push a media task forward at ANY length (redo / motion / a bare
// create verb without a noun).
const STRONG_CONT_RE = /\b(re-?generate|regenerier\w*|nochmal|noch\s*mal|neu|erneut|redo|again|zoom|spin|rotate|\bpan\b|animate|animier\w*|longer|shorter|faster|slower|laenger|kuerzer|schneller|langsamer|generier\w*|generate)\b/i
// WEAK signals (confirmations / "now") only count in a SHORT message, so "now"
// inside "now tell me about cats" never hijacks the media tool.
const WEAK_CONT_RE = /\b(go|do\s*it|yes|yep|yeah|sure|ok(ay)?|los|mach(\s*(es|mal|schon))?|tu\s*es|proceed|continue|weiter|jetzt|now|please|bitte|create|erstell\w*|render|produce|produzier\w*)\b/i
// Bare duration like "2 seconds" / "3s" — only sensible as a clip follow-up.
const BARE_DURATION_RE = /^\s*\d+\s*(s|sec|secs|seconds?|sek|sekunden?|min|minuten?)?\s*$/i
// A short complaint that nothing was produced should re-trigger the task.
const CONT_COMPLAINT_RE = /\b(nix|nichts|nicht|kein\w*|nothing|didn'?t|doesn'?t|won'?t)\b/i

/**
 * True when `text`, ON ITS OWN, is a follow-up that should advance an
 * already-running media task (caller must confirm there IS one — see
 * resolveChatToolRoute). Deliberately conservative for weak signals.
 */
export function isMediaContinuation(text: string): boolean {
  const t = lower(text).trim()
  if (!t) return false
  if (CONT_EXIT_RE.test(t)) return false
  if (BARE_DURATION_RE.test(t)) return true
  if (STRONG_CONT_RE.test(t)) return true
  const wordCount = t.split(/\s+/).length
  if (WEAK_CONT_RE.test(t) && wordCount <= 4) return true
  if (CONT_COMPLAINT_RE.test(t) && wordCount <= 6) return true
  return false
}

/** A recent message, reduced to what the router needs (decoupled from Message). */
export interface ChatToolRouteMsg {
  role: string
  content: string
  /** Set on assistant turns that produced media — the tool kind + its exact args
   *  so a bare "nochmal"/"again" can reproduce the SAME media deterministically. */
  mediaKind?: 'image' | 'video'
  mediaArgs?: Record<string, unknown>
}

export interface ChatToolRoute {
  /** `open`: the message is in a language the detector above cannot read
   *  (GH #224), so the tools ride along and the model decides. */
  capability: ChatToolCapability | 'open'
  /** Present for media routes; `args` carries the prior generation's parameters
   *  (prompt, inputImage, duration…) for a faithful regenerate. */
  mediaHint?: { kind: 'image' | 'video'; args?: Record<string, unknown> }
}

// ── Languages the detector does not read (GH #224, C51) ───────────
//
// Every pattern above is English or German. A Japanese "猫の画像を作って", a
// Spanish "dibuja un gato" or a Russian "найди в интернете" matched none of
// them, and the turn went to the plain path, where no tool exists: Chat Tools
// were, for everyone writing in another language, never on. Keyword lists for
// every language would never be complete. So the detector says when it cannot
// judge a message at all, and such a turn carries the tools; the model, which
// does read the language, decides whether to call one. English and German
// stay exactly as before.

/** Short, frequent words of English and German. */
const EN_DE_WORDS = new Set([
  'the', 'and', 'is', 'are', 'you', 'your', 'what', 'how', 'why', 'when', 'where', 'who', 'which',
  'please', 'can', 'could', 'would', 'should', 'this', 'that', 'with', 'for', 'my', 'it', 'of', 'to',
  'an', 'be', 'do', 'does', 'was', 'were', 'have', 'has', 'will', 'about', 'from', 'write', 'make',
  'tell', 'hi', 'hello', 'hey', 'thanks', 'thank', 'yes', 'i', 'me', 'a', 'in', 'on', 'one', 'name',
  'und', 'der', 'die', 'das', 'ist', 'ich', 'du', 'nicht', 'ein', 'eine', 'einen', 'mit', 'auf',
  'fuer', 'wie', 'bitte', 'mir', 'mich', 'kannst', 'kann', 'schreib', 'mach', 'zeig', 'es', 'sie',
  'hallo', 'danke', 'ja', 'nein', 'sind', 'wer', 'warum', 'wo', 'wann', 'welche', 'welcher', 'da',
])

/** Function words of the neighbouring languages that English and German do
 *  not use (Spanish, French, Italian, Portuguese, Dutch, Polish, Turkish).
 *  Words both sides share ("de", "a", "in", "die", "da", "per") are left out:
 *  only a positive sign of another language counts. */
const OTHER_WORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'del', 'y', 'que', 'en', 'por', 'para', 'con', 'como',
  'pero', 'haz', 'dibuja', 'quiero', 'puedes', 'hola', 'gracias', 'busca',
  'le', 'les', 'une', 'des', 'et', 'est', 'pour', 'avec', 'dans', 'sur', 'je', 'moi', 'bonjour',
  'merci', 'peux', 'fais', 'dessine', 'cherche',
  'il', 'lo', 'gli', 'di', 'che', 'su', 'sono', 'ciao', 'grazie', 'fammi', 'disegna', 'puoi', 'cerca',
  'os', 'uma', 'voce', 'obrigado', 'faca',
  'het', 'een', 'ik', 'niet', 'maak', 'zoek',
  'w', 'z', 'na', 'jest', 'czy', 'jak', 'prosze', 'zrob', 'narysuj',
  'bir', 've', 'bu', 'icin',
])

/**
 * Can the patterns above judge this message? False for a message mostly in a
 * non-Latin script (Japanese, Chinese, Russian, Arabic, ...), and for a Latin
 * one that plainly is another language: more of its words are function words
 * of Spanish, French, Italian, Portuguese, Dutch, Polish or Turkish than of
 * English and German, or it carries accents German does not use and no
 * English or German word at all. Everything else counts as read and stays on
 * the plain path as before, so a wrong "read" only keeps the old behaviour.
 */
export function detectorReads(text: string): boolean {
  const letters = (text || '').match(/\p{L}/gu) ?? []
  if (letters.length === 0) return true
  const latin = letters.filter((ch) => /\p{Script=Latin}/u.test(ch)).length
  if (latin / letters.length < 0.7) return false
  // Umlauts and eszett are spelled out first (entumlauten), so what is left
  // with an accent is not German.
  const words = lower(text).match(/\p{L}+/gu) ?? []
  const own = words.filter((w) => EN_DE_WORDS.has(w)).length
  const other = words.filter((w) => OTHER_WORDS.has(w.normalize('NFD').replace(/\p{M}/gu, ''))).length
  if (other > own) return false
  const accented = words.some((w) => /[\u00c0-\u024f]/.test(w))
  return !(own === 0 && accented)
}

/** How far back to look for the in-progress media task. */
const MEDIA_CONTEXT_WINDOW = 12

/**
 * Decide whether a plain-chat message should run through the chat-tools
 * executor — directly (verb+noun in this message) OR as a continuation of a
 * recent image/video task. `recent` is the conversation history BEFORE this
 * message (oldest→newest); the most recent entry is last.
 */
export function resolveChatToolRoute(
  text: string,
  hasImages: boolean,
  recent: ChatToolRouteMsg[],
): ChatToolRoute | null {
  const direct = detectChatToolCapability(text, hasImages)
  if (direct) {
    return direct === 'image' || direct === 'video'
      ? { capability: direct, mediaHint: { kind: direct } }
      : { capability: direct }
  }
  if (!isMediaContinuation(text)) return detectorReads(text) ? null : { capability: 'open' }

  const window = recent.slice(-MEDIA_CONTEXT_WINDOW)
  for (let i = window.length - 1; i >= 0; i--) {
    const m = window[i]
    // A prior assistant turn that actually produced media wins — reuse its args.
    if (m.role === 'assistant' && (m.mediaKind === 'image' || m.mediaKind === 'video')) {
      return { capability: m.mediaKind, mediaHint: { kind: m.mediaKind, args: m.mediaArgs } }
    }
    // Otherwise an earlier user message that asked for media establishes the kind.
    if (m.role === 'user') {
      const cap = detectChatToolCapability(m.content)
      if (cap === 'image' || cap === 'video') return { capability: cap, mediaHint: { kind: cap } }
    }
  }
  return detectorReads(text) ? null : { capability: 'open' }
}
