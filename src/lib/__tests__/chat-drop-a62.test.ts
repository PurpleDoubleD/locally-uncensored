/**
 * A62 (Discord, 22.11.2026, Linux Mint): a picture dropped on the chat field
 * showed the marking and then nothing. WebKitGTK brings the drop with the
 * file's address and no file. Such a drop now says so.
 *
 * Run: npx vitest run src/lib/__tests__/chat-drop-a62.test.ts
 */
import { describe, expect, it } from 'vitest'
import { dropMissedItsFiles } from '../chat-drop'

const drop = (types: string[], files = 0) => ({ types, files: { length: files } as FileList })

describe('A62: a drop that brings no file', () => {
  it('as WebKitGTK brings it, with the address only: told', () => {
    expect(dropMissedItsFiles(drop(['text/uri-list']))).toBe(true)
    expect(dropMissedItsFiles(drop(['Files']))).toBe(true)
  })
  it('NEGATIVE CONTROL: a drop with the file, or dropped text, says nothing', () => {
    expect(dropMissedItsFiles(drop(['Files'], 1))).toBe(false)
    expect(dropMissedItsFiles(drop(['text/plain']))).toBe(false)
    expect(dropMissedItsFiles(null)).toBe(false)
  })
})
