import { useCreateStore, type GalleryItem } from '../../../stores/createStore'
import type { loadImageRef } from './loadImage'
import { claimSource } from '../../../lib/create/late-input'

type ImageRef = Awaited<ReturnType<typeof loadImageRef>>

/**
 * W45 (3.1.4, Discord 18.11.2026: "edit photos in the gallery"): a picture of
 * the gallery goes into Create, Edit as its source, the way "Edit with mask"
 * takes a result, without opening the mask: Edit takes an instruction alone,
 * and the mask is one click away there. `prompt` is set when the caller
 * prepares the edit (W47, translate the text). Nothing runs: Create stays the
 * user's button.
 *
 * Returns a line for the user when the picture could not be loaded.
 */
export async function editGalleryPicture(
  item: GalleryItem,
  adopt: (item: GalleryItem) => Promise<ImageRef>,
  prompt?: string,
): Promise<string | null> {
  const st = useCreateStore.getState()
  st.setIntent('edit')
  if (prompt !== undefined) st.setPrompt(prompt)
  const wanted = claimSource()
  try {
    const ref = await adopt(item)
    if (wanted()) useCreateStore.getState().setSource(ref)
    return null
  } catch (err) {
    if (!wanted()) return null
    return `Could not load the picture for editing: ${err instanceof Error ? err.message : String(err)}`
  }
}
