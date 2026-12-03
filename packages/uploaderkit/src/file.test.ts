import { describe, expect, it } from 'vitest'

import { nameUpload, sanitizeFileName } from './file'

describe('sanitizeFileName', () => {
	/**
	 * The name that crashed production. It ends in `p.m.` + `.png`, so the raw
	 * string contains `..` and the traversal guard in `resolveKey` rejected the key —
	 * which the storage route then dropped as an unhandled rejection, killing
	 * the dyno. This case is the regression; it must never produce `..` again.
	 */
	it('survives the macOS screenshot that took the API down', () => {
		// The space before "p.m." is U+202F, which is what macOS actually writes.
		const result = sanitizeFileName(
			'Screenshot 2026-08-31 at 4.18.54\u202fp.m..png'
		)

		expect(result).toBe('screenshot-2026-08-31-at-4-18-54-p-m.png')
		expect(result).not.toContain('..')
	})

	it('keeps the extension instead of folding it into the stem', () => {
		// The reason `slugify` could not be reused: it collapses the dot too.
		expect(sanitizeFileName('Reporte Final.pdf')).toBe('reporte-final.pdf')
	})

	it.each([
		['acentos y ñ.PNG', 'acentos-y-n.png'],
		['  espacios   varios .jpeg', 'espacios-varios.jpeg'],
		['guiones---repetidos.webp', 'guiones-repetidos.webp'],
	])('normalizes %s', (input, expected) => {
		expect(sanitizeFileName(input)).toBe(expected)
	})

	describe('path syntax never survives', () => {
		it.each([
			'../../etc/passwd.pdf',
			'/absolute/path.pdf',
			'C:\\Windows\\evil.pdf',
		])('flattens %s to its last segment', input => {
			const result = sanitizeFileName(input)

			expect(result).not.toContain('/')
			expect(result).not.toContain('\\')
			expect(result).not.toContain('..')
		})

		/** A name that IS the traversal, with nothing else to keep. */
		it('falls back rather than emitting a dot segment', () => {
			expect(sanitizeFileName('..')).toBe('file')
			expect(sanitizeFileName('...')).toBe('file')
		})
	})

	describe('degenerate names', () => {
		it('falls back when nothing survives the slug', () => {
			expect(sanitizeFileName('')).toBe('file')
			expect(sanitizeFileName('¿¡!?')).toBe('file')
			// Punctuation stem, real extension: the extension is still worth keeping.
			expect(sanitizeFileName('***.png')).toBe('file.png')
		})

		it('keeps a name that has no extension', () => {
			expect(sanitizeFileName('CONTRATO firmado')).toBe('contrato-firmado')
		})

		/** A dotfile has no stem — treating the leading dot as a separator would
        leave an empty name carrying a suffix. */
		it('does not read a leading dot as an extension', () => {
			expect(sanitizeFileName('.env')).toBe('env')
		})

		it('keeps only the last extension of a double one', () => {
			expect(sanitizeFileName('backup.tar.gz')).toBe('backup-tar.gz')
		})
	})

	it('caps the length without leaving a trailing separator', () => {
		const long = `${'a b '.repeat(100)}.png`

		const result = sanitizeFileName(long)

		expect(result.length).toBeLessThanOrEqual(85)
		expect(result.endsWith('.png')).toBe(true)
		expect(result).not.toContain('-.')
	})

	it('is idempotent, so re-sanitizing a stored key is a no-op', () => {
		const once = sanitizeFileName(
			'Screenshot 2026-08-31 at 4.18.54\u202fp.m..png'
		)

		expect(sanitizeFileName(once)).toBe(once)
	})
})

describe('nameUpload', () => {
	it('keeps the sanitized name under the original policy', () => {
		expect(nameUpload('Final Report.PDF', 'original', 'abc')).toBe(
			'final-report.pdf'
		)
		expect(nameUpload('Final Report.PDF')).toBe('final-report.pdf')
	})

	it('replaces the stem with the id under the unique policy', () => {
		expect(nameUpload('Final Logo.webp', 'unique', 'k3f9x2qm7a1b')).toBe(
			'k3f9x2qm7a1b.webp'
		)
	})

	it('suffixes the stem with the id under the readable-unique policy', () => {
		expect(
			nameUpload('January Invoice.pdf', 'readable-unique', 'k3f9x2qm7a1b')
		).toBe('january-invoice-k3f9x2qm7a1b.pdf')
	})

	it('handles a name without an extension', () => {
		expect(nameUpload('CONTRACT', 'unique', 'id1')).toBe('id1')
		expect(nameUpload('CONTRACT', 'readable-unique', 'id1')).toBe(
			'contract-id1'
		)
	})

	it('mints a fresh, url-safe id per call when none is given', () => {
		const first = nameUpload('a.png', 'unique')
		const second = nameUpload('a.png', 'unique')

		expect(first).not.toBe(second)
		expect(first).toMatch(/^[0-9a-hjkmnp-tv-z]{12}\.png$/)
	})
})
