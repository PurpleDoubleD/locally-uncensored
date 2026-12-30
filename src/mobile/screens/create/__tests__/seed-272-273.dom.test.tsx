// @vitest-environment jsdom
/**
 * GH #272 and #273 on the phone, the places 3.1.4 left open: a picture taken
 * over from the gallery of the computer shows its real seed, and the seed of
 * a cloud model goes back to random.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { runSettings } from '../../../../lib/render/run-settings'
import { readGalleryItem } from '../../../remote/desktopCreate'
import { phoneItemOf } from '../parts/ComputerGallery'
import { SchemaFields } from '../parts/SchemaFields'

afterEach(cleanup)

describe('GH #272: a picture from the gallery of the computer', () => {
  const raw = { id: 'gal_1', media: 'image', mime: 'image/png', bytes: 3, prompt: 'a red bicycle', model: 'FLUX', width: 1024, height: 1024 }
  const seedLine = (o: object) => runSettings(phoneItemOf(readGalleryItem(o)!, 'blob:x')).find((s) => s.label === 'Seed')?.value

  it('shows the seed the computer says, and no line when it says none', () => {
    expect(seedLine({ ...raw, seed: 987654321, steps: 28, cfg: 3.5 })).toBe('987654321')
    expect(seedLine(raw)).toBeUndefined()
  })
})

describe('GH #273: the seed of a cloud model', () => {
  const sent: Record<string, unknown>[] = []
  function Host() {
    const [options, setOptions] = useState<Record<string, unknown>>({})
    sent.push(options)
    const set = (key: string, value: unknown) => {
      const next = { ...options }
      if (value === undefined) delete next[key]
      else next[key] = value
      setOptions(next)
    }
    return <SchemaFields host={{ model: 'nucleus-image', options, set }} only={['seed']} onOpen={() => undefined} />
  }

  it('is random until it is set, and random again with "Use a random seed"', () => {
    render(<Host />)
    expect(screen.getByText('Random')).toBeTruthy()
    expect(screen.queryByTestId('m-create-opt-seed-back')).toBeNull()
    fireEvent.change(screen.getByTestId('m-create-opt-seed'), { target: { value: '42' } })
    fireEvent.change(screen.getByTestId('m-create-opt-seed'), { target: { value: '0' } })
    expect(sent.at(-1)).toEqual({ seed: 0 })
    expect(screen.queryByText('Random')).toBeNull()
    fireEvent.click(screen.getByTestId('m-create-opt-seed-back'))
    expect(sent.at(-1)).toEqual({})
    expect(screen.getByText('Random')).toBeTruthy()
  })
})
