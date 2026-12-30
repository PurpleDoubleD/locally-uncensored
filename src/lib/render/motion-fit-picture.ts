// The character picture placed in the frame of the run (GitHub #453), as a PNG
// ComfyUI loads instead of the original. The original is not touched.
import { fillAround, type Rect } from './motion-fit'

export async function drawFittedPicture(picture: Blob, place: Rect, width: number, height: number): Promise<Blob> {
  const url = URL.createObjectURL(picture)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('No canvas')
    // A cutout has no background of its own.
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, width, height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, place.x, place.y, place.width, place.height)
    const frame = ctx.getImageData(0, 0, width, height)
    fillAround(frame.data, width, height, place)
    ctx.putImageData(frame, 0, 0)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The picture could not be written'))), 'image/png')
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}
