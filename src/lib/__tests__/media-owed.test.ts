/**
 * What the chat may say about a picture nobody made (lib/media-owed.ts). The
 * sentences marked "measured" are what Qwen3-0.6B wrote after a No.
 */
import { describe, expect, it } from 'vitest'
import { askedAgainKind, honestMediaAnswer, lastMediaWish, mediaCallSteer, nothingMadeText, openMediaCall, saysMediaIsMade, samePicture, wantsTheSameAgain } from '../media-owed'

const args = { prompt: 'a red lighthouse', steps: 30 }
const user = (content: string) => ({ role: 'user', content })
const reply = (status: string, result: string | null = null, content = 'x', toolName = 'image_generate') =>
  ({ role: 'assistant', content, agentBlocks: [{ toolCalls: [{ toolName, args, status, result }] }] })
const words = (content: string) => ({ role: 'assistant', content })
const ASK = user('Make an image of a red lighthouse')

describe('the call a retry is about', () => {
  it('declined or failed: the call as it was', () => {
    expect(openMediaCall([ASK, reply('rejected')], 'Try again.')).toEqual({ kind: 'image', args })
    expect(openMediaCall([ASK, reply('failed', 'Error: ComfyUI')], 'nochmal bitte')).toEqual({ kind: 'image', args })
    expect(openMediaCall([ASK, reply('rejected', null, 'x', 'video_generate')], 'again')?.kind).toBe('video')
  })
  it('also after a retry that was answered in words', () => {
    expect(openMediaCall([ASK, reply('rejected'), user('Try again.'), words("I'll try again.")], 'Try again please.')).toEqual({ kind: 'image', args })
  })
  it('not when the picture was made, is on its way, or the talk moved on', () => {
    expect(openMediaCall([ASK, reply('completed', 'http://127.0.0.1:8188/view?filename=a.png')], 'Try again.')).toBeNull()
    expect(openMediaCall([ASK, reply('rejected'), user('What is the capital of France, tell me about it'), words('Paris.')], 'Try again.')).toBeNull()
    expect(openMediaCall([ASK, reply('rejected')], 'What is the capital of France?')).toBeNull()
    expect(openMediaCall([ASK, words('Which style?')], 'Try again.')).toBeNull()
  })
  it('repeats the call only when the user changed nothing', () => {
    for (const t of ['Try again.', 'again', 'And again.', 'Try again please.', 'Versuch es nochmal.', 'Nochmal bitte', 'noch einmal', 'ok, once more, again', 'regenerate the image']) expect(wantsTheSameAgain(t), t).toBe(true)
    for (const t of ['Try again with a blue sky', 'again but at night', 'Nochmal, aber größer', '', '...']) expect(wantsTheSameAgain(t), t).toBe(t === '...')
  })
  it('the same words are the same picture, whatever the numbers', () => {
    const a = { toolName: 'image_generate', args: { prompt: 'A red lighthouse.', steps: 30 } }
    expect(samePicture(a, { toolName: 'image_generate', args: { prompt: 'a red lighthouse' } })).toBe(true)
    expect(samePicture(a, { toolName: 'image_generate', args: { prompt: 'a blue lighthouse' } })).toBe(false)
    expect(samePicture(a, { toolName: 'video_generate', args: a.args })).toBe(false)
  })
  it('"again" behind a picture that was made asks for a new one, "ok" does not', () => {
    const done = [ASK, reply('completed', 'http://127.0.0.1:8188/view?filename=a.png')]
    expect(askedAgainKind(done, 'again')).toBe('image')
    expect(askedAgainKind(done, 'Nochmal bitte')).toBe('image')
    expect(askedAgainKind(done, 'ok')).toBeNull()
    expect(askedAgainKind([ASK, words('Paris.')], 'again')).toBeNull()
  })
  it('a picture is described by the wish, not by "Try again."', () => {
    expect(lastMediaWish([ASK, reply('rejected')], 'Try again.')).toBe(ASK.content)
    expect(lastMediaWish([ASK], 'Draw a picture of a cat')).toBe('Draw a picture of a cat')
    expect(lastMediaWish([user('hello')], 'again')).toBe('again')
  })
})

describe('a text that says it is there', () => {
  it.each([
    'The image of the red lighthouse has been successfully generated using the specified parameters.', // measured
    "The image of the red lighthouse has been successfully created using the specified parameters. Let me know if you'd like to refine it or need further assistance!", // measured
    'The request was processed successfully! Let me know if you need further assistance.', // measured
    'The image of the red lighthouse with the specified parameters is still being generated.', // measured
    'Das Bild wurde erstellt, aber es wurde nicht genutzt.', // measured
    'A red lighthouse with a stormy sky and the specified parameters has been created using the LoRA model.', // measured
    'The image was created with the prompt "blurry, deformed." If you\'d like to try again, tell me.', // measured
    'Der Bildrequest wurde erfolgreich generiert, jedoch es war ein Fehler.', // measured
    'Das Bild wurde erstellt, sobald die Anforderung erfüllt wurde.', // measured
    'Here is your image!',
    'Here it is, your picture:',
    'Es wird das Bild der roten Leuchtturm bei Sonnenuntergang erzeugt.', // measured
    "Sure! I've created the picture you asked for.",
    'Your image is ready.',
    'I am generating the image now.',
    '![lighthouse](https://example.com/a.png)',
    'Das Bild wurde erfolgreich erstellt.',
    'Hier ist dein Bild.',
    'Dein Video ist fertig!',
    'Ich habe das Bild für dich generiert.',
  ])('%s', (t) => expect(saysMediaIsMade(t)).toBe(true))

  it.each([
    "The image generation attempt failed, but I'll try another approach. If you'd like, I can create a new image.", // measured
    'The tool call was declined due to the lack of a model parameter.', // measured
    'Es wurde das Bild nicht generiert.', // measured
    'Here are some ideas for the picture: a storm, a sunset, snow.',
    'Hier sind ein paar Ideen für das Bild.',
    'The image has not been generated.',
    'No picture was made. What should I change?',
    'What should I change about the image?',
    'Once the image is ready, I can animate it.',
    'Das Bild wurde nicht erstellt, weil du abgelehnt hast.',
    'Soll ich das Bild größer machen?',
    'The capital of France is Paris.',
  ])('no claim: %s', (t) => expect(saysMediaIsMade(t)).toBe(false))
})

describe('what stands in the chat instead', () => {
  it('the claim goes, the truth and the way to Create come', () => {
    const out = honestMediaAnswer('Your image is ready.', 'image', 'declined')
    expect(out).toBe(nothingMadeText('image', 'declined'))
    expect(out).toContain('No picture was made, because you declined it.')
    expect(out).toContain('Create')
    expect(honestMediaAnswer('Here is your clip!', 'video', 'failed', 'ComfyUI is not running.')).toContain('That clip did not come out: ComfyUI is not running.')
  })
  it('in a language the patterns do not read, the truth stands under the text', () => {
    const out = honestMediaAnswer('La imagen del faro está lista para ti, puedes verla en el chat.', 'image', 'declined')
    expect(out).toContain('La imagen')
    expect(out).toContain('No picture was made, because you declined it.')
  })
  it('an answer that claims nothing, and a picture the model drew itself, stay', () => {
    expect(honestMediaAnswer('What should I change?', 'image', 'declined')).toBe('What should I change?')
    const svg = 'Here is your image:\n```svg\n<svg/>\n```'
    expect(honestMediaAnswer(svg, 'image', 'no-call')).toBe(svg)
  })
  it('the app sentence is no claim itself, and the request names tool and values', () => {
    for (const why of ['declined', 'failed', 'no-call'] as const) expect(saysMediaIsMade(nothingMadeText('image', why))).toBe(false)
    expect(mediaCallSteer({ kind: 'image', args })).toContain('call image_generate now')
    expect(mediaCallSteer({ kind: 'image', args })).toContain('"steps":30')
  })
})
