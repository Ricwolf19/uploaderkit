import { COMPRESS_FORMAT_EXTENSIONS } from '../constants'
import type { CompressOptions } from '../types'

// Formats a canvas can re-encode. GIF would lose animation and SVG would
// rasterize, so both pass through untouched.
const COMPRESSIBLE = new Set(['image/jpeg', 'image/png', 'image/webp'])

/**
 * Whether `compressImage` can actually re-encode this file here: a format the
 * canvas writes, in an environment that can decode it. `useUploader` reads it
 * to judge `maxBytes` after compression instead of on the original.
 */
export const canCompress = (file: { type: string }): boolean =>
	COMPRESSIBLE.has(file.type) && typeof createImageBitmap === 'function'

const encode = (canvas: HTMLCanvasElement, type: string, quality: number) =>
	new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality))

/** Same base name, the extension of what the bytes now are. */
const withExtension = (name: string, extension: string): string => {
	const dot = name.lastIndexOf('.')
	return `${dot > 0 ? name.slice(0, dot) : name}.${extension}`
}

/**
 * Client-side image trim before upload: downscale to the scope's box and
 * re-encode at the scope's quality — in the scope's `format` when it names
 * one, renamed to match (`photo.png` → `photo.webp`). Re-encoding through a
 * canvas drops EXIF as a side effect — GPS and camera metadata never leave the
 * device, regardless of `stripExif` (a canvas cannot keep it).
 *
 * A browser that cannot write `format` answers with another type (older
 * Safari hands back PNG for WebP); those bytes are never labelled as the
 * format asked for — the file is re-encoded in its own format instead.
 *
 * Falls back to the original file whenever it cannot help: non-compressible
 * formats, environments without `createImageBitmap`, decode failures, or a
 * "compressed" result that came out larger.
 */
export const compressImage = async (
	file: File,
	{ maxWidth, maxHeight, quality = 0.8, format }: CompressOptions
): Promise<File> => {
	if (!canCompress(file)) return file

	try {
		const bitmap = await createImageBitmap(file)
		const scale = Math.min(
			1,
			(maxWidth ?? Infinity) / bitmap.width,
			(maxHeight ?? Infinity) / bitmap.height
		)

		const canvas = document.createElement('canvas')
		canvas.width = Math.max(1, Math.round(bitmap.width * scale))
		canvas.height = Math.max(1, Math.round(bitmap.height * scale))
		const context = canvas.getContext('2d')
		if (!context) return file
		context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
		bitmap.close()

		// The blob's own type is the only proof of what was encoded.
		const target = format && format !== file.type ? format : null
		const attempt = target ? await encode(canvas, target, quality) : null
		const converted = target && attempt?.type === target ? attempt : null
		const blob = converted ?? (await encode(canvas, file.type, quality))
		if (!blob || blob.size >= file.size) return file

		if (!converted || !target) {
			return new File([blob], file.name, { type: file.type })
		}
		return new File(
			[blob],
			withExtension(file.name, COMPRESS_FORMAT_EXTENSIONS[target]),
			{ type: target }
		)
	} catch {
		return file
	}
}
