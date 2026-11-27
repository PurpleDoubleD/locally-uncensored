// The Sound tab (3.1.4): speech in the voice of Voice, from the words in the
// prompt field. The run is useCreate's speakText; what it needs and what it
// cannot do is said there (lib/local-speech).

import { SPEECH_LANGUAGES_LINE } from '../../../lib/local-speech'

export function SoundTabControls() {
  return (
    <p className="t-control text-gray-500 text-center" data-sound-tab>
      {SPEECH_LANGUAGES_LINE}
    </p>
  )
}
