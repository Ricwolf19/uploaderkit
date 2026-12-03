// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { compressImage } from './compressImage'

const photo = (name: string, type: string, bytes = 10_000) =>
	new File([new Uint8Array(bytes)], name, { type })

const blobOf = (bytes: number, type: string) =>
	new Blob([new Uint8Array(bytes)], { type })

const ascii = (text: string) => [...text].map(char => char.charCodeAt(0))
const segment = (marker: number, payload: number[]) => [
	0xff,
	marker,
	0,
	payload.length + 2,
	...payload,
]
const JFIF = segment(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])
const EXIF_GPS = segment(0xe1, [
	...ascii('Exif'),
	0,
	0,
	...ascii('MM GPS 19.43N'),
])
const FRAME = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0])

/** A tiny real-shaped JPEG: SOI, header segments, a scan, EOI. */
const jpegFile = (name: string, ...segments: number[][]) =>
	new File(
		[
			new Uint8Array([
				0xff,
				0xd8,
				...segments.flat(),
				...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34],
				0xff,
				0xd9,
			]),
		],
		name,
		{ type: 'image/jpeg' }
	)

/** A PNG of pixels only: signature, IHDR, IDAT, IEND (CRCs are not read). */
const cleanPng = (name: string) => {
	const chunk = (type: string, length: number) => [
		0,
		0,
		0,
		length,
		...ascii(type),
		...new Array<number>(length + 4).fill(0),
	]
	return new File(
		[
			new Uint8Array([
				0x89,
				0x50,
				0x4e,
				0x47,
				0x0d,
				0x0a,
				0x1a,
				0x0a,
				...chunk('IHDR', 13),
				...chunk('IDAT', 3),
				...chunk('IEND', 0),
			]),
		],
		name,
		{ type: 'image/png' }
	)
}

const text = async (file: File) =>
	new TextDecoder().decode(await file.arrayBuffer())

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

	it('returns a clean original when the conversion is not smaller', async () => {
		stubCanvas(type => blobOf(20_000, type))
		const original = cleanPng('storefront.png')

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

describe('compressImage — metadata', () => {
	// The re-encode is what strips; keeping the original because it is
	// lighter would send its EXIF, GPS included.
	it('strips EXIF from a small jpeg even when the stripped copy is larger', async () => {
		stubCanvas(type => blobOf(5_000, type))
		const original = jpegFile('home.jpg', JFIF, EXIF_GPS, FRAME)
		expect(await text(original)).toContain('GPS')

		const result = await compressImage(original, { maxWidth: 800 })

		expect(result).not.toBe(original)
		expect(result.size).toBeGreaterThan(original.size)
		expect(await text(result)).not.toContain('Exif')
		expect(await text(result)).not.toContain('GPS')
		expect(result.name).toBe('home.jpg')
		expect(result.type).toBe('image/jpeg')
	})

	it('converts a png with metadata even when the conversion is larger', async () => {
		stubCanvas(type => blobOf(20_000, type))
		const original = photo('storefront.png', 'image/png')

		const result = await compressImage(original, { format: 'image/webp' })

		expect(result.name).toBe('storefront.webp')
		expect(result.size).toBe(20_000)
	})

	it('keeps an original that provably carries no metadata', async () => {
		stubCanvas(type => blobOf(5_000, type))
		const original = jpegFile('clean.jpg', JFIF, FRAME)

		expect(await compressImage(original, { maxWidth: 800 })).toBe(original)
	})

	it('lets the original travel with stripExif false when the copy is not smaller', async () => {
		stubCanvas(type => blobOf(5_000, type))
		const original = jpegFile('home.jpg', JFIF, EXIF_GPS, FRAME)

		expect(
			await compressImage(original, { maxWidth: 800, stripExif: false })
		).toBe(original)
	})

	it('still sends a smaller copy with stripExif false', async () => {
		stubCanvas(type => blobOf(10, type))
		const original = jpegFile('home.jpg', JFIF, EXIF_GPS, FRAME)

		const result = await compressImage(original, { stripExif: false })

		expect(result.size).toBe(10)
	})
})
