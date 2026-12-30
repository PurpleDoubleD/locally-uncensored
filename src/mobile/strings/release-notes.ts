/**
 * "What is new" for the phone (E21). Own texts: the desktop notes talk about
 * things a phone does not have. Filled by strand 5.
 *
 * Only what exists on the phone goes in here. Newest version first. A version
 * without an entry shows no page by itself: an empty sheet is worse than none.
 */
import { storePolicy, type StorePolicy } from '../policy/storePolicy'

export interface MobileReleaseNote {
  version: string
  /** One line under the version. */
  headline?: string
  /** The lines of this build: a feature the store switches close is not announced (see `noteItems`). */
  readonly items: readonly string[]
}

/** One line of a note. A plain text, or a text that belongs to a store switch. */
type NoteItem =
  | string
  | {
      text: string
      /** The line is about a feature that only exists where this switch is on. */
      needs?: 'remoteDesktop' | 'remoteCreate' | 'externalProviders'
      /** The same line for a build that must not speak of prices (switch pricingWords). */
      unpriced?: string
    }

/** Pure: the lines of a note as a build with this policy shows them. */
export function noteItems(items: readonly NoteItem[], policy: Pick<StorePolicy, 'remoteDesktop' | 'remoteCreate' | 'externalProviders' | 'pricingWords'>): string[] {
  const out: string[] = []
  for (const item of items) {
    if (typeof item === 'string') out.push(item)
    else if (item.needs && !policy[item.needs]) continue
    else out.push(!policy.pricingWords && item.unpriced ? item.unpriced : item.text)
  }
  return out
}

function note(version: string, headline: string, items: readonly NoteItem[]): MobileReleaseNote {
  return {
    version,
    headline,
    get items() {
      return noteItems(items, storePolicy())
    },
  }
}

// 3.1.0 (N2, 08.11.2026): what of CHANGELOG [3.1.0] exists on the phone.
const ITEMS_310: readonly NoteItem[] = [
  {
    text: 'In a chat with your computer, hold the microphone to speak, or tap it for hands free. Your computer writes down what you say and the answer is read aloud.',
    needs: 'remoteDesktop',
  },
  'The prompt has one row under the field with the settings button, Attach and Send.',
  'Settings, Backup and import has "Restore chats from the automatic backup". It brings back chats the backup on this phone holds that are not in your list, and the chat list shows a note when there are any.',
  'A chat you deleted on this phone is not offered back.',
  'When the chats on this phone cannot be read at start, they are restored from the backup.',
  'The gallery keeps every picture, not only the newest 200.',
  'The gallery on this phone has no hide or tag buttons.',
  {
    text: 'In a chat of your computer, a question only the computer shows (open an unknown web address, change a setting, install a workflow) no longer keeps this phone waiting. The AI asks you for the link, or to do it at the computer.',
    needs: 'remoteDesktop',
  },
  'Settings, Account says that your account keeps credits and memories, not chats.',
]

// 3.1.3 (#255): the memory line, shown again on the 3.1.5 page for whoever skipped 3.1.3.
const MEMORY_313 = 'A memory is no longer cut at 500 characters without a word. A long one ends at a sentence and says how much was left out, and Japanese, Chinese and Korean words are found by the search.'

// 3.1.5 page, shown again on the 3.1.6 phone (3.1.6 changes nothing there).
const ITEMS_315: readonly NoteItem[] = [
  'In a long agent run, shortening the history no longer repeats until the run ends. Your requests, open items and values stay. After two attempts in a row that did not fit, older steps are only shortened, so a very long run can still lose detail.',
  'The tools of LU read "LU Service", "LU Models", "LU Download" and "LU Open Settings".',
  {
    text: 'Create on your computer lists the LoRAs there that fit the model, each with a switch and a strength. Both galleries show which ones a picture used.',
    needs: 'remoteCreate',
  },
  {
    text: 'A picture made on your computer keeps its real seed, steps and CFG in both galleries. A seed you set goes back to random with "Use a random seed".',
    needs: 'remoteCreate',
  },
  {
    text: 'A picture your computer makes for this phone arrives also when the computer saves its pictures to an output folder of its own.',
    needs: 'remoteCreate',
  },
  {
    text: 'When your computer has unloaded its chat model, this phone says that the computer is loading it, and the computer loads it again, instead of "not reachable".',
    needs: 'remoteDesktop',
  },
  {
    text: 'A refused pairing or message says what happened: a code that is no longer valid, or a connection that was disturbed on the way.',
    needs: 'remoteDesktop',
  },
  'The 3D view shows the whole model, with the bars beside it, also in the large view.',
  'The microphone button turns until real sound arrives, and the line under the text moves with your voice.',
  MEMORY_313,
]

// 3.1.7: what of CHANGELOG [3.1.7] exists on the phone.
const ITEMS_317: readonly NoteItem[] = [
  'On Android 16 the keyboard stays open in the Create prompt.',
  'When the connection drops while LU Cloud already works on a training or a preset step, the page says the run goes on and no longer offers to start it again.',
  'The credits you have left stand at the end of the settings button under the field, and a note above the field says when there are none.',
  'In a chat the thoughts stand in the order they happened, and the steps after an interim answer stand under it.',
  {
    text: 'In a chat of your computer, a turn from this phone stays in the chat\'s folder, also when the computer lets the agent work on the whole computer.',
    needs: 'remoteDesktop',
  },
]

// 3.1.10: what of CHANGELOG [3.1.10] exists on the phone.
const ITEMS_3110: readonly NoteItem[] = [
  {
    text: 'When the chat model of your computer is not loaded, your message waits, the computer loads it, and the message goes out by itself. If that fails, this phone says why.',
    needs: 'remoteDesktop',
  },
  {
    text: 'Clips made on your computer from this phone have a Length slider, with the limits of each video model.',
    needs: 'remoteCreate',
  },
  'A pasted link to a model page without a GGUF file says so in the model search.',
]

export const MOBILE_RELEASE_NOTES: readonly MobileReleaseNote[] = [
  // 3.1.10: its two phone lines lead, then the 3.1.7 page for phones that come from 3.1.6.
  note('3.1.10', 'Choose how long a clip from your computer runs.', [...ITEMS_3110, ...ITEMS_317]),
  // 3.1.8: nothing of it is written for the phone. 3.1.7 was a pre-release
  // package only, so most phones come from 3.1.6 and get the 3.1.7 page here.
  note('3.1.8', 'The keyboard stays open in Create, and your credits are under the prompt.', [...ITEMS_317, ...ITEMS_315]),
  // 3.1.7: the lines that reach the phone first, then the 3.1.5 page for whoever skipped it.
  note('3.1.7', 'The keyboard stays open in Create, and your credits are under the prompt.', [...ITEMS_317, ...ITEMS_315]),
  // 3.1.6 (fix release): nothing in it reaches the phone. The phone package
  // still carries 3.1.6, so the 3.1.5 page stays for whoever skipped it.
  note('3.1.6', 'Pick the LoRAs of your computer in Create.', ITEMS_315),
  // 3.1.5: the two lines that reach the phone come first. 3.1.4 was a prerelease only, so its page follows here for whoever skipped it.
  // 3.1.4 (desktop feature release): on the phone Create on your computer (A75, A76, A77, A80), the engine that wakes (W72), the pairing sentences (W73), the 3D view and the microphone; the 3.1.3 memory line follows for whoever skipped it.
  note('3.1.5', 'Pick the LoRAs of your computer in Create.', ITEMS_315),
  // 3.1.3 (desktop feature release): on the phone only the shared memory store changed (#255), so that line leads and the 3.1.2 page follows for whoever skipped it.
  note('3.1.3', 'Long chats keep their memories whole.', [
    MEMORY_313,
    {
      text: 'Once a long chat had to be shortened, the app cut it at a different place on every message, so LU Cloud could not reuse what it had already read and every message was charged in full. Now the cut stays in place and the earlier part is reused.',
      unpriced: 'Once a long chat had to be shortened, the app cut it at a different place on every message, so LU Cloud could not reuse what it had already read. Now the cut stays in place and the earlier part is reused.',
    },
    ...ITEMS_310,
  ]),
  // 3.1.2 (19.11.2026, hotfix A40 for the Mac engine): nothing changed on the phone, so it keeps the 3.1.1 page for whoever skipped it.
  note('3.1.2', 'Long chats on LU Cloud cost what they should again.', [
    {
      text: 'Once a long chat had to be shortened, the app cut it at a different place on every message, so LU Cloud could not reuse what it had already read and every message was charged in full. Now the cut stays in place and the earlier part is reused.',
      unpriced: 'Once a long chat had to be shortened, the app cut it at a different place on every message, so LU Cloud could not reuse what it had already read. Now the cut stays in place and the earlier part is reused.',
    },
    ...ITEMS_310,
  ]),
  // 3.1.1 (17.11.2026, hotfix): who comes from 3.0.10 never saw the 3.1.0 page, so it follows the fix.
  note('3.1.1', 'Long chats on LU Cloud cost what they should again.', [
    {
      text: 'Once a long chat had to be shortened, the app cut it at a different place on every message, so LU Cloud could not reuse what it had already read and every message was charged in full. Now the cut stays in place and the earlier part is reused.',
      unpriced: 'Once a long chat had to be shortened, the app cut it at a different place on every message, so LU Cloud could not reuse what it had already read. Now the cut stays in place and the earlier part is reused.',
    },
    ...ITEMS_310,
  ]),
  note('3.1.0', 'Talk to your computer, and your chats and your gallery.', ITEMS_310),
  // 3.0.10 is the next phone app after 3.0.7 (3.0.8 and 3.0.9 shipped none): what came since then.
  note('3.0.10', 'What changed since 3.0.7.', [
    {
      text: 'Chats on your computer: a chat you share there with "Continue on phone" shows up under Remote desktop. Write in it, start a new one in Chat, Agent or Code, and allow or deny its tools from here.',
      needs: 'remoteDesktop',
    },
    { text: 'Create on your computer has all its tools, its gallery under "On my computer", an area to paint for edits and your trained characters.', needs: 'remoteCreate' },
    'On Android the keyboard stays open in the Create prompt, so a prompt that is already there can be changed.',
    'A character training you stop is no longer reported as trained.',
    'When the chat list comes back without its chats, the backup on this phone keeps the previous copy of those chats instead of replacing it.',
  ]),
  // 3.0.7 is the first version the phone app ships with (the desktop of 3.0.5 and 3.0.6 had no phone app).
  note('3.0.7', 'LU is on your phone.', [
    'Chat with models that run on this phone. No connection needed, and such a chat is not sent to any server.',
    'A model list made for phones. Every model says if it fits this phone before you download it.',
    {
      text: 'LU Cloud for the models that are too large for a phone, with one switch and a price before anything runs.',
      unpriced: 'LU Cloud for the models that are too large for a phone, with one switch.',
    },
    'Create images, video and audio on LU Cloud, with a gallery on this phone.',
    'Attach photos and files, and ask questions about your documents.',
    'Agent mode with web search, memory and workflows.',
    'Dictation and reading aloud through LU Cloud.',
    { text: 'Remote desktop: use the models of your own computer from this phone.', needs: 'remoteDesktop' },
    'Back up all chats to a file, restore them, and import chats from ChatGPT, Claude or Gemini.',
    { text: 'Your own keys: add Anthropic, Groq, OpenRouter or any OpenAI compatible endpoint, and its models show up in the model list.', needs: 'externalProviders' },
    'Light and dark theme, and text that follows the text size of your phone.',
  ]),
]

/** The notes of one version, or undefined when nobody wrote any. */
export function mobileReleaseNoteFor(version: string): MobileReleaseNote | undefined {
  return MOBILE_RELEASE_NOTES.find((note) => note.version === version)
}
