import { describe, expect, it } from 'vitest'

import { isMetadataFree } from './imageMetadata'

const ascii = (text: string) => [...text].map(char => char.charCodeAt(0))
const u32BE = (value: number) => [
	(value >>> 24) & 0xff,
	(value >>> 16) & 0xff,
	(value >>> 8) & 0xff,
	value & 0xff,
]
const u32LE = (value: number) => u32BE(value).reverse()

// ─── JPEG: SOI, header segments, SOS, scan data, EOI ─────────────────────────

const segment = (marker: number, payload: number[]) => [
	0xff,
	marker,
	(payload.length + 2) >> 8,
	(payload.length + 2) & 0xff,
	...payload,
]
const JFIF = segment(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])
const QUANT = segment(
	0xdb,
	Array.from({ length: 65 }, () => 1)
)
const FRAME = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0])
const EXIF = segment(0xe1, [...ascii('Exif'), 0, 0, ...ascii('MM GPS 19.43N')])
const COMMENT = segment(0xfe, ascii('shot at home'))
const SCAN = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34]
const EOI = [0xff, 0xd9]

const jpeg = (...segments: number[][]) =>
	new Uint8Array([0xff, 0xd8, ...segments.flat(), ...SCAN, ...EOI])

// ─── PNG: signature, chunks (CRC not checked) ────────────────────────────────

const chunk = (type: string, data: number[] = []) => [
	...u32BE(data.length),
	...ascii(type),
	...data,
	0,
	0,
	0,
	0,
]
const png = (...chunks: number[][]) =>
	new Uint8Array([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk(
			'IHDR',
			Array.from({ length: 13 }, () => 0)
		),
		...chunks.flat(),
		...chunk('IEND'),
	])

// ─── WebP: RIFF container ────────────────────────────────────────────────────

const riff = (fourcc: string, data: number[]) => [
	...ascii(fourcc),
	...u32LE(data.length),
	...data,
	...(data.length % 2 ? [0] : []),
]
const webp = (...chunks: number[][]) => {
	const body = [...ascii('WEBP'), ...chunks.flat()]
	return new Uint8Array([...ascii('RIFF'), ...u32LE(body.length), ...body])
}

describe('isMetadataFree', () => {
	it.each([
		['a JFIF jpeg', jpeg(JFIF, QUANT, FRAME), 'image/jpeg'],
		['a bare jpeg', jpeg(QUANT, FRAME), 'image/jpeg'],
		[
			'a png of pixels',
			png(chunk('pHYs', [0, 0, 0, 1, 0, 0, 0, 1, 1]), chunk('IDAT', [1, 2, 3])),
			'image/png',
		],
		['a lossy webp', webp(riff('VP8 ', [1, 2, 3])), 'image/webp'],
	])('proves %s clean', (_, bytes, type) => {
		expect(isMetadataFree(bytes, type)).toBe(true)
	})

	it.each([
		['a jpeg with EXIF (GPS)', jpeg(JFIF, EXIF, QUANT, FRAME), 'image/jpeg'],
		['a jpeg with a comment', jpeg(JFIF, COMMENT, QUANT, FRAME), 'image/jpeg'],
		[
			'a jpeg with data after its end',
			new Uint8Array([...jpeg(JFIF, QUANT, FRAME), 0, 0, 0, 1]),
			'image/jpeg',
		],
		['a truncated jpeg', jpeg(JFIF).subarray(0, 10), 'image/jpeg'],
		[
			'a png with eXIf',
			png(chunk('eXIf', ascii('MM GPS')), chunk('IDAT', [1])),
			'image/png',
		],
		[
			'a png with text',
			png(chunk('tEXt', ascii('Comment\0home')), chunk('IDAT', [1])),
			'image/png',
		],
		[
			'a png with an ICC profile',
			png(chunk('iCCP', [1, 2]), chunk('IDAT', [1])),
			'image/png',
		],
		[
			'a png with data after IEND',
			new Uint8Array([...png(chunk('IDAT', [1])), 9]),
			'image/png',
		],
		[
			'a webp with EXIF',
			webp(
				riff(
					'VP8X',
					Array.from({ length: 10 }, () => 0)
				),
				riff('VP8 ', [1]),
				riff('EXIF', ascii('MM GPS'))
			),
			'image/webp',
		],
		[
			'a webp with XMP',
			webp(riff('VP8 ', [1]), riff('XMP ', ascii('<x/>'))),
			'image/webp',
		],
		[
			'a webp whose size lies',
			new Uint8Array([...webp(riff('VP8 ', [1, 2])), 0, 0]),
			'image/webp',
		],
		['bytes that are no image', new Uint8Array(64), 'image/png'],
		['a jpeg named as a png', jpeg(JFIF, QUANT, FRAME), 'image/png'],
		[
			'a format it does not read',
			new Uint8Array([0x47, 0x49, 0x46, 0x38]),
			'image/gif',
		],
	])('cannot prove %s clean', (_, bytes, type) => {
		expect(isMetadataFree(bytes, type)).toBe(false)
	})
})
