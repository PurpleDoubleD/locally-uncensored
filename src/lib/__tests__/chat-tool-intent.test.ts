import { describe, it, expect } from 'vitest'
import {
  detectChatToolCapability,
  detectChatToolIntent,
  isTimeSensitiveQuestion,
  isMediaContinuation,
  resolveChatToolRoute,
  CHAT_TOOLS,
  noToolRanNote,
  NO_TOOL_RAN_NOTE,
  type ChatToolRouteMsg,
} from '../chat-tool-intent'

describe('detectChatToolCapability', () => {
  it('exposes exactly the six curated tools', () => {
    // 3.1.0 (P-L): web_research, search and read in one call.
    expect([...CHAT_TOOLS].sort()).toEqual(
      ['file_write', 'image_generate', 'video_generate', 'web_fetch', 'web_research', 'web_search'].sort(),
    )
  })

  describe('image', () => {
    for (const p of [
      'draw me a picture of a red apple',
      'generate an image of a sunset over mountains',
      'make a logo for my coffee shop',
      'mal mir ein bild von einem hund',
      'erstelle eine grafik mit einem berg',
      'zeichne ein porträt einer katze',
    ]) {
      it(`image: "${p}"`, () => expect(detectChatToolCapability(p)).toBe('image'))
    }
  })

  describe('video', () => {
    for (const p of [
      'make a short video of waves at the beach',
      'generate a clip of a flying bird',
      'animate this image into a video',
      'erstelle ein video von einem wasserfall',
      'animier das bild',
    ]) {
      it(`video: "${p}"`, () => expect(detectChatToolCapability(p)).toBe('video'))
    }

    it('prefers video when both a video and image noun appear', () => {
      expect(detectChatToolCapability('turn this picture into a short video')).toBe('video')
    })

    it('routes "animate" with an attached image to video', () => {
      expect(detectChatToolCapability('animate this', true)).toBe('video')
    })
  })

  describe('web', () => {
    for (const p of [
      'search the web for the latest python version',
      'google who won the champions league final',
      'look up the current bitcoin price',
      'what is the weather in Berlin right now',
      'such im web nach den neuesten nvidia treibern',
      'recherchiere die aktuellen news zu KI',
      // Mac 3.1.4, 02.12.2026: "research" as an order, English and German.
      'do a deep research to that topic',
      'do a normal research',
      'do some research on heat pumps',
      'can you research the best e-bikes',
      'Research the cheapest flights to Rome',
      'research this for me',
      'mach eine tiefe Recherche zu Waermepumpen',
      'starte eine Recherche zu dem Thema',
      'recherchier das bitte',
      // A new chat on the Mac: the tool by its name.
      'Research Tool',
      'use the web search tool',
      'can you use the browser tool',
      'nimm das Recherche-Werkzeug',
      'nimm das Such-Werkzeug',
      // David's own words (review 02.12.2026) keep routing.
      'use the web search tool and search for the topic of food',
      'Suche im Internet nach Waermepumpen',
      'such mir die Oeffnungszeiten vom Rathaus',
      'such nach neuen Treibern',
      'do a deep search on that topic',
      'summarize this page https://example.com/post',
      'open https://news.ycombinator.com and tell me the top story',
    ]) {
      it(`web: "${p}"`, () => expect(detectChatToolCapability(p)).toBe('web'))
    }
  })

  describe('file', () => {
    for (const p of [
      'write a file called notes.txt with my todo list',
      'save this to a file',
      'create a hello.html with a heading',
      'schreib eine datei mit dem text hallo',
      'speicher das als output.json',
      'export the result to a csv file',
      // Still a target when the name is the object of the write.
      'write the list to `notes.md`',
      'save it as notes.md in the workspace',
    ]) {
      it(`file: "${p}"`, () => expect(detectChatToolCapability(p)).toBe('file'))
    }
  })

  describe('plain conversation must NOT route (no false positives)', () => {
    for (const p of [
      'hi there',
      'how are you today?',
      'explain how recursion works',
      'what is the capital of France',
      'tell me a joke',
      'can you help me understand quantum entanglement',
      'i like the picture you described earlier', // mentions "picture" but no create verb
      'thanks, that was helpful',
      'write a haiku about autumn', // "write" but no file noun/extension
      'make it shorter please',
      'what do you think about this idea',
      'summarize the conversation so far', // no page/url noun
      // 3.0.4 box run: a file name mentioned as text is not a file to write.
      'Write two short sentences. Put the file name `notes.md` in backticks and the word **important** in bold.',
      'Put notes.md in backticks.',
      'Schreib zwei Saetze und setz den Dateinamen notes.md fett.',
      // "research" as a noun in a sentence stays a plain chat (Mac 3.1.4).
      'my research paper is about bees',
      'research shows that coffee is fine',
      'I work in a research group',
      'Research is hard work',
      'help me make a research proposal outline',
      'meine Recherche hat ergeben, dass es stimmt',
      'my tools are in the garage',
      'which browser is the fastest',
      // Review 02.12.2026: in doubt no tools.
      'are such tools safe to use?',
      'name animals such as dogs and cats',
      'let us do a deep dive into this function',
      'Research on this is thin, what do you think?',
      'Research into bees has a long history',
    ]) {
      it(`plain: "${p}"`, () => expect(detectChatToolCapability(p)).toBeNull())
    }
  })

  it('detectChatToolIntent is the boolean wrapper', () => {
    expect(detectChatToolIntent('draw a cat')).toBe(true)
    expect(detectChatToolIntent('hello')).toBe(false)
    expect(detectChatToolIntent('')).toBe(false)
  })
})

// 2026-06-20 — the real "football" chat: every media FOLLOW-UP missed the
// single-message detector and dropped to plain chat, so the model planned in
// circles or faked "(generating…)" and produced nothing.
describe('isMediaContinuation', () => {
  for (const p of [
    'ok go', 'go', 'do it', 'yes', 'jetzt', 'los',
    '2 seconds just zoom in', '2 seconds', '3s',
    'nochmal neu', 'noch mal', 'neu', 'again', 'regenerate', 'redo',
    'geberuere das video neu', // typo'd "generiere" — caught via "neu"
    'ok generiere jetzt', 'du generierst nix.',
    'make it longer', 'spin it', 'länger bitte',
  ]) {
    it(`continuation: "${p}"`, () => expect(isMediaContinuation(p)).toBe(true))
  }
  for (const p of [
    'thanks', 'thank you', 'danke', 'perfekt', 'cool', 'nice', 'super',
    'danke das war super', 'stop', 'cancel',
    'now tell me about cats', // "now" but too long → not a bare continuation
    'what is the capital of France', 'tell me a joke', 'explain recursion',
  ]) {
    it(`not a continuation: "${p}"`, () => expect(isMediaContinuation(p)).toBe(false))
  }
})

describe('resolveChatToolRoute — context-aware media continuation', () => {
  const videoBlock: ChatToolRouteMsg = {
    role: 'assistant', content: 'Here is your clip',
    mediaKind: 'video', mediaArgs: { prompt: 'a football, zoom in', inputImage: 'football.png', duration: 2 },
  }

  it('a direct verb+noun request still routes', () => {
    expect(resolveChatToolRoute('generate an image of a football', false, [])?.capability).toBe('image')
    expect(resolveChatToolRoute('make a short video of waves', false, [])?.capability).toBe('video')
  })

  it('a bare "ok generiere jetzt" reuses the prior video block ARGS (faithful regenerate)', () => {
    const recent: ChatToolRouteMsg[] = [
      { role: 'user', content: 'now make a video out of that image' },
      videoBlock,
      { role: 'user', content: 'nochmal neu' },
      { role: 'assistant', content: '(Generating the video…)' }, // the fake-gen turn, no block
    ]
    const r = resolveChatToolRoute('ok generiere jetzt', false, recent)
    expect(r?.capability).toBe('video')
    expect(r?.mediaHint?.kind).toBe('video')
    expect(r?.mediaHint?.args).toEqual({ prompt: 'a football, zoom in', inputImage: 'football.png', duration: 2 })
  })

  it('a continuation infers the kind from an earlier user request when no block exists yet', () => {
    const recent: ChatToolRouteMsg[] = [
      { role: 'user', content: 'now make a video out of that image' },
      { role: 'assistant', content: 'How long should it be, and what motion?' },
    ]
    const r = resolveChatToolRoute('2 seconds just zoom in', false, recent)
    expect(r?.capability).toBe('video')
    expect(r?.mediaHint?.kind).toBe('video')
  })

  it('does NOT route a bare continuation with no recent media context', () => {
    const recent: ChatToolRouteMsg[] = [
      { role: 'user', content: 'explain recursion' },
      { role: 'assistant', content: 'Recursion is when a function calls itself…' },
    ]
    expect(resolveChatToolRoute('ok go', false, recent)).toBeNull()
  })

  it('praise after a media turn does NOT re-trigger the tool', () => {
    expect(resolveChatToolRoute('perfekt danke', false, [videoBlock])).toBeNull()
  })

  it('a NEW explicit web request after media routes to web, not the sticky media', () => {
    expect(
      resolveChatToolRoute('search the web for the weather in Berlin', false, [videoBlock])?.capability,
    ).toBe('web')
  })

  it('only looks back a bounded window (stale media far in the past is ignored)', () => {
    const recent: ChatToolRouteMsg[] = [
      videoBlock, // oldest
      ...Array.from({ length: 14 }, (_, i): ChatToolRouteMsg => ({ role: i % 2 ? 'assistant' : 'user', content: `chit chat ${i}` })),
    ]
    expect(resolveChatToolRoute('ok go', false, recent)).toBeNull()
  })
})

// ── Deutsch bekommt dieselben Werkzeuge wie Englisch (Persona B3) ────────

describe('die Erkennung darf nicht an der Sprache haengen', () => {
  /**
   * Persona-Lauf vom 03.09.2026, `llama3.2:3b`, normaler Chat. Zweimal in
   * frischen Chats getippt:
   *
   *   „Hol bitte die Seite https://example.com und sag mir woertlich,
   *    welche Ueberschrift dort steht."
   *
   * Im Netzwerk-Payload an Ollama stand **kein `tools`-Feld**. Das Modell
   * antwortete, es koenne keine URLs aufrufen. Dieselbe Bitte auf Englisch,
   * gleicher Chat, gleiches Modell: `tools: [web_search, web_fetch,
   * file_write]` und eine korrekte Antwort. Die Plugins-Leiste sagte dabei
   * die ganze Zeit „Chat Tools · web · file · image · video" — die App
   * behauptete also, die Werkzeuge seien an.
   *
   * Zwei Luecken steckten darin:
   *
   * 1. „hol" fehlte in der deutschen Verbliste. Sie kannte oeffne/lies/
   *    fasse/ruf…auf — aber nicht das Verb, das man am ehesten tippt.
   * 2. Die Persona schreibt „woertlich" und „Ueberschrift", also deutsches
   *    Umlaut-freies Tippen. Ein Muster, das auf „öffne" besteht, verfehlt
   *    „oeffne" — und wer keine Umlaute tippt, tippt sie nirgends.
   */
  const persona = 'Hol bitte die Seite https://example.com und sag mir woertlich, welche Ueberschrift dort steht.'

  it('erkennt den Satz der Persona', () => {
    expect(detectChatToolCapability(persona)).toBe('web')
  })

  it('erkennt dieselbe Bitte mit den ueblichen deutschen Verben', () => {
    for (const satz of [
      'Hole bitte die Seite https://example.com',
      'Oeffne die Seite https://example.com',
      'Öffne die Seite https://example.com',
      'Ruf die Webseite example.com auf',
      'Zeig mir bitte die Seite https://example.com',
      'Lade die Seite https://example.com und fasse sie zusammen',
      'Schau dir bitte den Artikel auf example.com an',
      'Besuche die Webseite example.com',
    ]) {
      expect(detectChatToolCapability(satz), satz).toBe('web')
    }
  })

  it('umlautfrei getipptes Deutsch zaehlt ueberall gleich', () => {
    // Nicht nur beim Abrufen: wer keine Umlaute tippt, tippt auch beim Bild
    // und beim Video keine.
    expect(detectChatToolCapability('Male mir ein Gemaelde von einer Katze')).toBe('image')
    expect(detectChatToolCapability('Male mir ein Gemälde von einer Katze')).toBe('image')
    expect(detectChatToolCapability('Erstelle ein Portraet von einem Hund')).toBe('image')
    expect(isMediaContinuation('laenger bitte')).toBe(true)
    expect(isMediaContinuation('länger bitte')).toBe(true)
    expect(isMediaContinuation('tschuess')).toBe(false)
  })

  it('gewoehnliche Unterhaltung bleibt auf dem schnellen Weg', () => {
    // Der Preis eines Fehlalarms ist echt: der Zug laeuft dann durch den
    // Werkzeug-Ausfuehrer, und genau daran verschluckt sich ein 3B-Modell.
    for (const satz of [
      'Wie geht es dir heute?',
      'Erklaer mir mal, wie Rekursion funktioniert',
      'Ich habe auf https://example.com gelesen, dass Katzen viel schlafen',
      'Danke, das war hilfreich',
      'Was haeltst du von dieser Idee?',
    ]) {
      expect(detectChatToolCapability(satz), satz).toBeNull()
    }
  })
})

describe('noToolRanNote (Mac 3.1.4: "LU has no tools")', () => {
  it.each(['which tools do you have?', 'hast du ein Werkzeug fuer sowas', 'can you browse', 'go online and check',
    'do you have a browser?', 'can you use your tools for this', 'kannst du ins Internet', 'what tools can you use'])('"%s" gets the note', (t) => {
    expect(noToolRanNote(t)).toBe(NO_TOOL_RAN_NOTE)
  })
  it.each([
    'tell me a joke', 'explain recursion', 'wie geht es dir',
    // review 02.12.2026: everyday words, not a question about the model's tools
    'write me a small web app in React', 'is my wifi online?', 'which tools do I need to fix a bike',
    'my research paper is about bees', 'explain how a web browser renders a page', 'welche Werkzeuge brauche ich fuer ein Regal',
  ])('Gegenprobe: "%s" gets none', (t) => {
    expect(noToolRanNote(t)).toBeNull()
  })
})

// GH #294: "When did Dolly Parton die" went out without tools, so a local
// model answered from its training data. Questions whose answer changes with
// time route to the web tools; the English "die" only in a question about a
// death, never the German article, and nothing a person owns.
describe('a question that changes with time goes to the web (GH #294)', () => {
  it.each([
    'When did Dolly Parton die', 'when did dolly parton die?', 'Did Dolly Parton die?', 'Has Dolly Parton died?',
    'Is Dolly Parton still alive?', 'Is Dolly Parton dead?', 'How old is Dolly Parton?',
    'Who is the current president of the United States?', 'who is the ceo of openai',
    'Wann ist Dolly Parton gestorben?', 'Wann starb Dolly Parton?', 'Lebt Dolly Parton noch?', 'Ist Dolly Parton tot?',
    'Wer ist der aktuelle Bundeskanzler?', 'Wie alt ist Dolly Parton?',
  ])('%s', (text) => {
    expect(isTimeSensitiveQuestion(text)).toBe(true)
    expect(detectChatToolCapability(text)).toBe('web')
  })

  it.each([
    'is my battery dead?', 'why did my plant die?', 'how did my fish die', 'how old is the universe?',
    'who was the first president of the united states?', 'die Katze schlaeft', 'Erklaer mir die Photosynthese',
    'Is the server dead?', 'How do I kill a process that will not die?', 'What does the die command do in perl?',
    'Wie alt ist das Universum?', 'Ist die Datei tot?', 'Lebt die Pflanze noch?', 'Who is the main character in Hamlet?',
  ])('Gegenprobe: %s', (text) => {
    expect(isTimeSensitiveQuestion(text)).toBe(false)
    expect(detectChatToolCapability(text)).toBeNull()
  })
})
