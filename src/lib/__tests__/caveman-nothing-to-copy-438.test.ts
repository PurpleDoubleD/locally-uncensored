/**
 * GH #438: with Caveman Mode on Full, "hi what you can do?" was answered with
 * "[AI] [list] [abilities]. [code] [run] [help]. [ask] [task]." The style
 * prompt carried the pattern "[thing] [action] [reason]. [next step]." and a
 * small model wrote the pattern down instead of an answer. Ultra did the same
 * with its list of short forms and its "X -> Y".
 */
import { describe, expect, it } from 'vitest'
import { CAVEMAN_PROMPTS, CAVEMAN_REMINDERS, DEFAULT_SETTINGS } from '../constants'
import { CAVEMAN_PROMPTS as PAGE_PROMPTS, CAVEMAN_REMINDERS as PAGE_REMINDERS } from '../../../mobile-client/caveman.js'
import { useSettingsStore } from '../../stores/settingsStore'

const LEVELS = ['lite', 'full', 'ultra'] as const

describe('GH #438: the Caveman prompts hold nothing a small model can copy', () => {
  for (const level of LEVELS) {
    it(`${level}: no placeholder in brackets`, () => {
      expect(CAVEMAN_PROMPTS[level]).not.toMatch(/[[\]<>{}]/)
    })

    it(`${level}: no pattern and no slash list of short forms`, () => {
      expect(CAVEMAN_PROMPTS[level]).not.toMatch(/pattern:|->|\w+\/\w+\/\w+/i)
    })

    it(`${level}: a way of writing, no order to answer (the agent then skipped its tools)`, () => {
      expect(CAVEMAN_PROMPTS[level]).not.toMatch(/\banswer the\b/i)
    })

    it(`${level}: the page for the phone sends the same words`, () => {
      expect((PAGE_PROMPTS as Record<string, string>)[level]).toBe(CAVEMAN_PROMPTS[level])
      expect((PAGE_REMINDERS as Record<string, string>)[level]).toBe(CAVEMAN_REMINDERS[level])
    })
  }
})

describe('GH #438: Caveman Mode is never on by itself', () => {
  const migrate = useSettingsStore.persist.getOptions().migrate!

  it('a fresh install starts with it off', () => {
    expect(DEFAULT_SETTINGS.cavemanMode).toBe('off')
    expect(useSettingsStore.getState().settings.cavemanMode).toBe('off')
  })

  it('an update of a profile from before the mode leaves it off', async () => {
    const next = await migrate({ settings: { theme: 'dark' }, personas: [] }, 1) as { settings: { cavemanMode: string } }
    expect(next.settings.cavemanMode).toBe('off')
  })

  it('an update keeps what the user picked, in both directions', async () => {
    for (const mode of ['off', 'full']) {
      const next = await migrate({ settings: { cavemanMode: mode }, personas: [] }, 1) as { settings: { cavemanMode: string } }
      expect(next.settings.cavemanMode).toBe(mode)
    }
  })
})
