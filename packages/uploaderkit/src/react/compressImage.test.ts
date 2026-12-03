// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { compressImage } from './compressImage'

const photo = (name: string, type: string, bytes = 10_000) =>
	new File([new Uint8Array(bytes)], name, { type })

const blobOf = (bytes: number, type: string) =>
	new Blob([new Uint8Array(bytes)], { type })

/**
 * A canvas that encodes whatever `encode` answers for the requested type.
 * Answering another type is how a browser that cannot write a format replies
 * — older Safari hands back PNG when asked for WebP.
 */
const stubCanvas = (encode: (type: string) => Blob | null) => {
	const drawImage = vi.fn()
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
		drawImage,
	} as never)
	const toBlob = vi
		.spyOn(HTMLCanvasElement.prototype, 'toBlob')
		.mockImplementation((callback, type) => callback(encode(type ?? '')))
	return { drawImage, toBlob }
}

beforeEach(() => {
	vi.stubGlobal(
		'createImageBitmap',
		vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() }))
	)
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('compressImage — format', () => {
	it('re-encodes to the scope format, resized, and renames the file to match', async () => {
		const { drawImage, toBlob } = stubCanvas(type => blobOf(1_000, type))

		const result = await compressImage(
			photo('storefront.v2.png', 'image/png'),
			{
				maxWidth: 800,
				quality: 0.85,
				format: 'image/webp',
			}
		)

		expect(toBlob).toHaveBeenCalledOnce()
		expect(toBlob.mock.calls[0]!.slice(1)).toEqual(['image/webp', 0.85])
		expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 800, 600)
		// Validation judges by name on both sides: WebP bytes named `.png`
		// would fail the magic-number check.
		expect(result.name).toBe('storefront.v2.webp')
		expect(result.type).toBe('image/webp')
		expect(result.size).toBe(1_000)
	})

	it('keeps the input format when the browser cannot encode the one asked for', async () => {
		const { toBlob } = stubCanvas(type =>
			type === 'image/webp' ? blobOf(2_000, 'image/png') : blobOf(1_500, type)
		)

		const result = await compressImage(photo('storefront.jpg', 'image/jpeg'), {
			maxWidth: 800,
			format: 'image/webp',
		})

		// The PNG the browser fell back to is never labelled as WebP.
		expect(toBlob.mock.calls.map(call => call[1])).toEqual([
			'image/webp',
			'image/jpeg',
		])
		expect(result.name).toBe('storefront.jpg')
		expect(result.type).toBe('image/jpeg')
		expect(result.size).toBe(1_500)
	})

	it('returns the original when the conversion is not smaller', async () => {
		stubCanvas(type => blobOf(20_000, type))
		const original = photo('storefront.png', 'image/png')

		const result = await compressImage(original, { format: 'image/webp' })

		expect(result).toBe(original)
	})

	it('does not rename a file that already is the format', async () => {
		const { toBlob } = stubCanvas(type => blobOf(1_000, type))

		const result = await compressImage(photo('storefront.webp', 'image/webp'), {
			maxWidth: 800,
			format: 'image/webp',
		})

		expect(toBlob).toHaveBeenCalledOnce()
		expect(result.name).toBe('storefront.webp')
		expect(result.type).toBe('image/webp')
	})
})

describe('compressImage — without a format', () => {
	it('keeps the name and the format of the input', async () => {
		const { toBlob } = stubCanvas(type => blobOf(1_000, type))

		const result = await compressImage(photo('a.jpeg', 'image/jpeg'), {
			maxWidth: 800,
		})

		expect(toBlob.mock.calls.map(call => call[1])).toEqual(['image/jpeg'])
		expect(result.name).toBe('a.jpeg')
		expect(result.type).toBe('image/jpeg')
	})

	it('passes formats a canvas would flatten through untouched', async () => {
		const { toBlob } = stubCanvas(type => blobOf(1_000, type))
		const gif = photo('loop.gif', 'image/gif')

		expect(await compressImage(gif, { format: 'image/webp' })).toBe(gif)
		expect(toBlob).not.toHaveBeenCalled()
	})
})
