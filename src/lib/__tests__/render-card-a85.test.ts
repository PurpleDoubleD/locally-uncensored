/**
 * A85 (GitHub #276): the hardware list showed only the processor and did not
 * say what that means for Create.
 *
 * Run: npx vitest run src/lib/__tests__/render-card-a85.test.ts
 */
import { describe, it, expect } from 'vitest'
import { isRenderCard, noRenderCardLine } from '../render-card'

describe('A85: no graphics card to render on', () => {
  it('only the graphics of an Intel processor: the list says what that means', () => {
    const line = noRenderCardLine([{ vendor: 'intel', name: 'Intel(R) UHD Graphics 770' }])
    expect(line).toBe('No graphics card LU can render on was found (only Intel(R) UHD Graphics 770, which shares the system memory). Create runs images and video on the processor: many times slower, and each model has to fit into system memory, where it takes about twice its file size. Local 3D needs a graphics card.')
  })
  it('nothing found at all says so too', () => {
    expect(noRenderCardLine([])).toMatch(/^No graphics card LU can render on was found\. Create runs/)
  })
  it('the graphics part of a Ryzen processor is no render card either', () => {
    expect(isRenderCard({ vendor: 'amd', name: 'AMD Radeon(TM) Graphics' })).toBe(false)
    expect(isRenderCard({ vendor: 'unknown', name: 'Microsoft Basic Display Adapter' })).toBe(false)
  })
  it('COUNTER-CHECK: NVIDIA, a Radeon card and Intel Arc keep the list silent', () => {
    expect(noRenderCardLine([{ vendor: 'intel', name: 'Intel(R) UHD Graphics 770' }, { vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060' }])).toBe('')
    expect(noRenderCardLine([{ vendor: 'amd', name: 'AMD Radeon RX 6600' }])).toBe('')
    expect(noRenderCardLine([{ vendor: 'intel', name: 'Intel(R) Arc(TM) A770 Graphics' }])).toBe('')
  })
})
