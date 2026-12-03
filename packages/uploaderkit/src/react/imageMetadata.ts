const ascii = (bytes: Uint8Array, start: number, length: number): string =>
	String.fromCharCode(...bytes.subarray(start, start + length))

const byteAt = (bytes: Uint8Array, index: number): number => bytes[index] ?? -1

const uint32BE = (bytes: Uint8Array, index: number): number =>
	((byteAt(bytes, index) << 24) |
		(byteAt(bytes, index + 1) << 16) |
		(byteAt(bytes, index + 2) << 8) |
		byteAt(bytes, index + 3)) >>>
	0

const uint32LE = (bytes: Uint8Array, index: number): number =>
	(byteAt(bytes, index) |
		(byteAt(bytes, index + 1) << 8) |
		(byteAt(bytes, index + 2) << 16) |
		(byteAt(bytes, index + 3) << 24)) >>>
	0

/**
 * JPEG markers a plain image needs before its scan: APP0 (JFIF), the frame
 * headers (SOFn), Huffman and quantization tables, arithmetic conditioning
 * and the restart interval. APP1–APP15 (EXIF, XMP, ICC, IPTC, Adobe) and COM
 * are what this exists to catch.
 */
const isRenderingMarker = (marker: number): boolean =>
	marker === 0xe0 ||
	marker === 0xdb ||
	marker === 0xdd ||
	(marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8)

const jpegIsMetadataFree = (bytes: Uint8Array): boolean => {
	if (byteAt(bytes, 0) !== 0xff || byteAt(bytes, 1) !== 0xd8) return false
	let index = 2
	while (index + 4 <= bytes.length) {
		if (byteAt(bytes, index) !== 0xff) return false
		const marker = byteAt(bytes, index + 1)
		// Start of scan: the headers are over. Data appended after the end of
		// image (a motion photo's video, a vendor trailer) is not proven clean.
		if (marker === 0xda) {
			return (
				byteAt(bytes, bytes.length - 2) === 0xff &&
				byteAt(bytes, bytes.length - 1) === 0xd9
			)
		}
		if (!isRenderingMarker(marker)) return false
		const length = (byteAt(bytes, index + 2) << 8) | byteAt(bytes, index + 3)
		if (length < 2) return false
		index += 2 + length
	}
	return false
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** Chunks that only describe pixels. `eXIf`, `tEXt`, `iTXt`, `iCCP`… are not. */
const PNG_RENDERING_CHUNKS = new Set([
	'IHDR',
	'PLTE',
	'IDAT',
	'IEND',
	'tRNS',
	'cHRM',
	'gAMA',
	'sRGB',
	'sBIT',
	'bKGD',
	'pHYs',
])

const pngIsMetadataFree = (bytes: Uint8Array): boolean => {
	if (!PNG_SIGNATURE.every((byte, index) => byteAt(bytes, index) === byte)) {
		return false
	}
	let index = PNG_SIGNATURE.length
	while (index + 12 <= bytes.length) {
		const length = uint32BE(bytes, index)
		const chunk = ascii(bytes, index + 4, 4)
		if (!PNG_RENDERING_CHUNKS.has(chunk)) return false
		index += 12 + length
		// Nothing may follow the end chunk.
		if (chunk === 'IEND') return index === bytes.length
	}
	return false
}

/** Chunks that only describe pixels. `EXIF`, `XMP ` and `ICCP` are not. */
const WEBP_RENDERING_CHUNKS = new Set([
	'VP8 ',
	'VP8L',
	'VP8X',
	'ALPH',
	'ANIM',
	'ANMF',
])

const webpIsMetadataFree = (bytes: Uint8Array): boolean => {
	if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') {
		return false
	}
	// The RIFF size must account for every byte: a trailer is not proven clean.
	if (uint32LE(bytes, 4) + 8 !== bytes.length) return false
	let index = 12
	while (index + 8 <= bytes.length) {
		const chunk = ascii(bytes, index, 4)
		if (!WEBP_RENDERING_CHUNKS.has(chunk)) return false
		const length = uint32LE(bytes, index + 4)
		index += 8 + length + (length % 2)
	}
	return index === bytes.length
}

/**
 * Proof that an image carries nothing a re-encode would strip — EXIF (GPS,
 * camera), XMP, IPTC, comments, text chunks, colour profiles. It walks the
 * container and answers `true` only when every block before the image data is
 * on an allowlist of what rendering needs. Anything else, including bytes it
 * cannot parse or data trailing the image, counts as metadata: this decides
 * whether an original may travel instead of its stripped copy, so a wrong
 * `true` would leak a location.
 */
export const isMetadataFree = (bytes: Uint8Array, type: string): boolean => {
	switch (type) {
		case 'image/jpeg':
			return jpegIsMetadataFree(bytes)
		case 'image/png':
			return pngIsMetadataFree(bytes)
		case 'image/webp':
			return webpIsMetadataFree(bytes)
		default:
			return false
	}
}
