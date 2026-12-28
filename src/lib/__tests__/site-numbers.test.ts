// @vitest-environment jsdom
/**
 * Every cloud number on the website against one file, docs/cloud-facts.json.
 *
 * scripts/check-cloud-sales.mjs compares the pages with the web repository, but
 * it needs a second checkout and runs by hand. The facts file is written by
 * scripts/site-numbers.mjs from that checkout; this test runs on every commit
 * and holds the pages against the file.
 *
 * Run: npx vitest run src/lib/__tests__/site-numbers.test.ts
 */
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { countClaims, DATED_PAGE, NOT_A_CATALOGUE_COUNT, readable, toNumber } from '../../../scripts/site-claims.mjs'

const facts = JSON.parse(readFileSync('docs/cloud-facts.json', 'utf8'))
const numbers = {
  ...facts.counts,
  flash_hosted: facts.flash_models_by_tier.hosted,
  flash_pro: facts.flash_models_by_tier['hosted-pro'],
}
const parse = (path: string) => new DOMParser().parseFromString(readFileSync(path, 'utf8'), 'text/html')
const pricing = parse('docs/pricing/index.html')
const pools = ['hosted', 'hosted-pro', 'hosted-max'].map((tier) => facts.plans[tier].monthly_credits as number)
const shown = (n: number) => n.toLocaleString('en-US')

const wrongCounts = (text: string, allowed: string[] = []) => {
  const wrong: string[] = []
  for (const [what, pattern, expected] of countClaims(numbers) as [string, RegExp, () => number[]][]) {
    for (const hit of text.matchAll(pattern)) {
      // "12 of the 34 cloud chat models we measured" counts the test run.
      if (what === 'chat models' && /of the $/i.test(text.slice(0, hit.index))) continue
      if (allowed.includes(hit[0].toLowerCase())) continue
      if (!expected().includes(toNumber(hit[1])!)) wrong.push(`"${hit[0]}", the cloud has ${expected().join(' or ')}`)
    }
  }
  return wrong
}

describe('the website and docs/cloud-facts.json', () => {
  it('count the same models in running text, on every page', () => {
    const wrong = readdirSync('docs', { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.(html|txt|md)$/.test(name) && !DATED_PAGE.test(`/${name}`))
      .flatMap((name) => wrongCounts(readable(readFileSync(`docs/${name}`, 'utf8')), NOT_A_CATALOGUE_COUNT.get(name)).map((w) => `${name}: ${w}`))
    expect(wrong).toEqual([])
  })

  it('would notice a stale count', () => {
    expect(wrongCounts(`All ${numbers.chat + 1} chat models`)).toHaveLength(1)
    expect(wrongCounts(`Hosted includes ${numbers.flash_hosted + 1} Flash`)).toHaveLength(1)
    expect(wrongCounts(`${numbers.open_video - 1} video models`)).toHaveLength(1)
  })

  it('count the same models in the anchored numbers and the home page tile', () => {
    for (const name of readdirSync('docs', { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.html'))) {
      const html = readFileSync(`docs/${name}`, 'utf8')
      if (!/data-(catalog-count|flash-model-count)=/.test(html)) continue
      const page = new DOMParser().parseFromString(html, 'text/html')
      for (const el of page.querySelectorAll<HTMLElement>('[data-catalog-count]')) {
        expect([el.dataset.catalogCount, el.textContent], name).toEqual([String(numbers.chat), String(numbers.chat)])
      }
      for (const el of page.querySelectorAll<HTMLElement>('[data-flash-model-count]')) {
        const count = String(facts.flash_models_by_tier[el.dataset.flashTier ?? 'hosted-max'])
        expect([el.dataset.flashModelCount, el.textContent], name).toEqual([count, count])
      }
    }
    expect(readFileSync('docs/index.html', 'utf8'))
      .toContain(`>${numbers.open_image}</b><span>open image models, plus <em>${numbers.open_video}</em> open video models`)
  })

  it('charge the same credits in every row of the pricing page, and the plan columns follow', () => {
    const rows = [...pricing.querySelectorAll('[data-open-image-row], [data-open-video-row], [data-studio-row]')]
    expect(rows.length).toBeGreaterThan(100)
    for (const row of rows) {
      const name = row.querySelector<HTMLElement>('[data-open-model-id], [data-studio-model-id]')!
      const id = name.dataset.openModelId ?? name.dataset.studioModelId!
      const credits = facts.credits_per_run[id] as number
      expect([...row.querySelectorAll('td')].map((td) => td.textContent), id)
        .toEqual([credits, ...pools.map((pool) => Math.floor(pool / credits))].map(shown))
      const anchor = row.querySelector<HTMLElement>('[data-image-credits], [data-clip-credits], [data-studio-credits]')!
      expect(Number(anchor.dataset.imageCredits ?? anchor.dataset.clipCredits ?? anchor.dataset.studioCredits), id).toBe(credits)
    }
    expect(pricing.querySelectorAll('[data-open-image-row]')).toHaveLength(numbers.open_image)
    expect(pricing.querySelectorAll('[data-open-video-row]')).toHaveLength(numbers.open_video)
  })

  it('list the same models in the complete catalogue, and every group counts itself', () => {
    const list = (el: ParentNode) => [...el.querySelectorAll<HTMLElement>('[data-all-model-id]')].map((li) => li.dataset.allModelId!)
    const groups = [...pricing.querySelectorAll('details.luc-model-group')]
    for (const group of groups) expect(Number(group.querySelector('summary span')!.textContent)).toBe(list(group).length)
    expect(list(groups[0]).sort()).toEqual([...facts.chat_model_ids].sort())
    const all = list(pricing)
    const section = pricing.querySelector<HTMLElement>('[data-all-model-count]')!
    expect(Number(section.dataset.allModelCount)).toBe(all.length)
    expect(section.textContent).toContain(`${numbers.chat} chat models and ${all.length - numbers.chat} Create models`)
  })

  it('print the Seedance 2.6 price table as it is booked', () => {
    for (const path of ['docs/seedance-2-6-uncensored/index.html', 'docs/blog/seedance-2-6-uncensored-video.html']) {
      const page = parse(path)
      for (const [seconds, credits] of Object.entries(facts.seedance_2_6_clip_credits as Record<string, number[]>)) {
        const row = [...page.querySelectorAll('tr')].find((tr) => tr.querySelector('td')?.textContent === `${seconds} seconds`)
        expect([...row!.querySelectorAll('td')].slice(1).map((td) => td.textContent), `${path}, ${seconds} s`).toEqual(credits.map(shown))
      }
      expect(page.body.textContent).toContain(`starts at ${shown(facts.seedance_2_6_clip_credits[4][0])} credits`)
    }
  })
})
