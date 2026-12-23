import { useEffect, useState } from 'react'
import { onStorageReadChange, storageReadFailures } from '../../lib/storage-health'
import { chatReadFailure, chatsNotSavedText } from '../../lib/chats-not-saved'
import { hostPlatform } from '../../lib/host-platform'
import { Hinweis } from '../ui/Hinweis'

/**
 * Says it when the chat store cannot be read (B10): until then the chat list
 * looked empty or restored, and nothing new was kept. Stays while the store is
 * unreadable and goes once a read comes back. See lib/chats-not-saved.ts.
 */
export function ChatsNotSavedHint() {
  const [text, setText] = useState<string | null>(() => chatsNotSavedText(chatReadFailure(storageReadFailures()), hostPlatform()))
  useEffect(() => {
    const look = () => setText(chatsNotSavedText(chatReadFailure(storageReadFailures()), hostPlatform()))
    look()
    return onStorageReadChange(look)
  }, [])
  if (!text) return null
  // A chat that is not kept is lost work: the error tone, one line, no box.
  return (
    <div data-testid="chats-not-saved-hint" className="mx-2 mt-2">
      <Hinweis ton="fehler">{text}</Hinweis>
    </div>
  )
}
