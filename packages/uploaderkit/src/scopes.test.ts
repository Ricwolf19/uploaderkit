import { describe, expect, it } from 'vitest'

import { MB } from './constants'
import { getMimeType, sanitizeFileName } from './file'
import {
	assertProviderSupports,
	defineScopes,
	hasStableKey,
	ownsKey,
	resolveKey,
	resolveReplaceMode,
	resolveScopePrefix,
	ScopeError,
	validateForScope,
} from './scopes'
import type { FileLike, ScopeConfig, StorageProvider } from './types'

const fileOf = (name: string, bytes: number[] = [], size = bytes.length) =>
	({
		name,
		size,
		type: getMimeType(name),
		arrayBuffer: async () => new Uint8Array(bytes).buffer,
	}) satisfies FileLike

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46]

const registry = defineScopes({
	'company-documents': {
		path: (id, file) => `Companies/${id}/documents/${file.name}`,
		visibility: 'private',
		accept: ['pdf'],
		maxBytes: 20 * MB,
		category: 'pdf',
		encrypt: true,
	},
	'user-avatar': {
		path: id => `Users/${id}/avatar`,
		visibility: 'public',
		accept: ['png', 'jpg', 'webp'],
		maxBytes: 5 * MB,
		category: 'image',
		compress: { maxWidth: 512, quality: 0.8 },
		overwrite: true,
	},
})

const providerWith = (signedUrl: boolean): StorageProvider => ({
	name: signedUrl ? 'gcs' : 'toy',
	capabilities: { signedUrl, resumable: false, rangeRead: false },
	put: async () => ({ key: 'k', url: 'u' }),
	get: async () => new Uint8Array(),
	delete: async () => true,
	list: async () => [],
	...(signedUrl ? { signedUrl: async () => 'https://signed' } : {}),
})

describe('defineScopes', () => {
	it('exposes names and derives the accept attribute', () => {
		expect(registry.names).toEqual(['company-documents', 'user-avatar'])
		expect(registry.accept('user-avatar')).toBe('.png,.jpg,.webp')
		expect(registry.has('company-documents')).toBe(true)
		expect(registry.has('nope')).toBe(false)
	})

	it('lists the declared scopes when asked for an unknown one', () => {
		expect(() => registry.get('nope')).toThrow(/Declared: company-documents/)
	})

	it('rejects a scope that widens its category', () => {
		expect(() =>
			defineScopes({
				bad: {
					path: id => id,
					visibility: 'public',
					accept: ['pdf', 'mp4'],
					maxBytes: MB,
					category: 'pdf',
				},
			})
		).toThrow(ScopeError)
	})

	it('rejects compression on a scope that takes non-images', () => {
		expect(() =>
			defineScopes({
				bad: {
					path: id => id,
					visibility: 'public',
					accept: ['pdf'],
					maxBytes: MB,
					compress: { maxWidth: 100 },
				},
			})
		).toThrow(/only applies to images/)
	})

	it('rejects an empty accept list', () => {
		expect(() =>
			defineScopes({
				bad: {
					path: id => id,
					visibility: 'public',
					accept: [],
					maxBytes: MB,
				},
			})
		).toThrow(/cannot be empty/)
	})
})

describe('validateForScope', () => {
	it('accepts a file the scope allows', async () => {
		const result = await validateForScope(
			registry,
			'company-documents',
			fileOf('acta.pdf', PDF_HEADER)
		)
		expect(result.valid).toBe(true)
	})

	it('rejects an extension the scope does not list', async () => {
		const result = await validateForScope(
			registry,
			'company-documents',
			fileOf('foto.png', [0x89, 0x50, 0x4e, 0x47])
		)
		expect(result).toMatchObject({
			valid: false,
			code: 'extension-not-allowed',
		})
	})

	it('applies the scope size ceiling', async () => {
		const result = await validateForScope(
			registry,
			'user-avatar',
			fileOf('big.png', [], 6 * MB)
		)
		expect(result).toMatchObject({ valid: false, code: 'too-large' })
	})
})

describe('assertProviderSupports', () => {
	it('accepts a provider that can sign', () => {
		expect(() =>
			assertProviderSupports(registry, providerWith(true))
		).not.toThrow()
	})

	it('refuses private scopes on a provider that cannot sign', () => {
		expect(() => assertProviderSupports(registry, providerWith(false))).toThrow(
			/company-documents/
		)
	})
})

describe('resolveKey', () => {
	const sanitized = defineScopes({
		docs: {
			path: (id, file) => `Docs/${id}/${sanitizeFileName(file.name)}`,
			visibility: 'private',
			accept: ['png'],
			maxBytes: 1024,
		},
	})

	it('accepts a name whose dots are not a path segment', () => {
		expect(
			resolveKey(sanitized, 'docs', 'c1', fileOf('a. b..png'))
		).not.toContain('..')
	})

	it('still blocks a real traversal segment', () => {
		const raw = defineScopes({
			docs: {
				path: (id, file) => `Docs/${id}/${file.name}`,
				visibility: 'private',
				accept: ['png'],
				maxBytes: 1024,
			},
		})

		expect(() =>
			resolveKey(raw, 'docs', 'c1', fileOf('../../etc/passwd.png'))
		).toThrow(/unsafe key/)
	})

	it('builds the key from the scope', () => {
		expect(
			resolveKey(registry, 'company-documents', 'abc', fileOf('acta.pdf'))
		).toBe('Companies/abc/documents/acta.pdf')
	})

	it('blocks traversal coming from a file name', () => {
		expect(() =>
			resolveKey(
				registry,
				'company-documents',
				'abc',
				fileOf('../../etc/passwd')
			)
		).toThrow(/unsafe key/)
	})
})

const base = {
	visibility: 'private',
	accept: ['pdf'],
	maxBytes: 1 * MB,
} satisfies Omit<ScopeConfig, 'path'>

describe('resolveReplaceMode', () => {
	it('sweeps the entity when the key carries the file name', () => {
		const scope = {
			...base,
			path: (id: string, file: { name: string }) => `X/${id}/${file.name}`,
		}
		expect(resolveReplaceMode(scope)).toBe('entity')
	})

	it('only overwrites the key when the path ignores the file name', () => {
		// Nothing to sweep: the provider replaces the object in place, so the
		// extra list call per upload would buy nothing.
		const scope = { ...base, path: (id: string) => `X/${id}/single.pdf` }
		expect(hasStableKey(scope)).toBe(true)
		expect(resolveReplaceMode(scope)).toBe('key')
	})

	it('keeps siblings when the scope holds a collection', () => {
		const scope = {
			...base,
			maxFiles: 10,
			path: (id: string, file: { name: string }) => `X/${id}/${file.name}`,
		}
		expect(resolveReplaceMode(scope)).toBe('key')
	})

	it('lets a scope opt out of every sweep', () => {
		const scope = {
			...base,
			replace: false as const,
			path: (id: string, file: { name: string }) => `X/${id}/${file.name}`,
		}
		expect(resolveReplaceMode(scope)).toBe(false)
	})
})

describe('resolveScopePrefix', () => {
	it('defaults to the folder of the resolved key', () => {
		const scope = {
			...base,
			path: (id: string, file: { name: string }) => `X/${id}/docs/${file.name}`,
		}
		expect(resolveScopePrefix(scope, 'abc')).toBe('X/abc/docs')
	})

	it('honours an explicit prefix', () => {
		const scope = {
			...base,
			prefix: (id: string) => `X/${id}/only-here`,
			path: (id: string, file: { name: string }) =>
				`X/${id}/only-here/${file.name}`,
		}
		expect(resolveScopePrefix(scope, 'abc')).toBe('X/abc/only-here')
	})
})

describe('defineScopes validation', () => {
	it('rejects an entity-wide replace on a collection', () => {
		expect(() =>
			defineScopes({
				expediente: {
					...base,
					maxFiles: 10,
					replace: 'entity',
					path: (id: string, file: { name: string }) => `X/${id}/${file.name}`,
				},
			})
		).toThrow(ScopeError)
	})

	it('rejects a non-positive maxFiles', () => {
		expect(() =>
			defineScopes({
				bad: { ...base, maxFiles: 0, path: (id: string) => `X/${id}/a.pdf` },
			})
		).toThrow(/positive integer/)
	})

	it('rejects a sweep that would reach another scope', () => {
		// `avatar` would sweep `Users/{id}`, which also holds `docs`.
		expect(() =>
			defineScopes({
				avatar: {
					...base,
					path: (id: string, file: { name: string }) =>
						`Users/${id}/${file.name}`,
				},
				docs: {
					...base,
					maxFiles: 5,
					path: (id: string, file: { name: string }) =>
						`Users/${id}/docs/${file.name}`,
				},
			})
		).toThrow(/would sweep/)
	})

	it('accepts sibling folders under the same entity', () => {
		expect(() =>
			defineScopes({
				identity: {
					...base,
					path: (id: string, file: { name: string }) =>
						`Users/${id}/identity/${file.name}`,
				},
				docs: {
					...base,
					maxFiles: 5,
					path: (id: string, file: { name: string }) =>
						`Users/${id}/docs/${file.name}`,
				},
			})
		).not.toThrow()
	})

	it('rejects an entity sweep rooted at the bucket', () => {
		expect(() =>
			defineScopes({
				loose: {
					...base,
					path: (_id: string, file: { name: string }) => file.name,
				},
			})
		).toThrow(/bucket-root/)
	})

	it('still runs the core validations', () => {
		expect(() =>
			defineScopes({
				empty: { ...base, accept: [], path: (id: string) => `X/${id}/a.pdf` },
			})
		).toThrow(ScopeError)
	})
})

describe('defineScopes compress.format', () => {
	const photo = {
		visibility: 'public',
		maxBytes: 1 * MB,
		category: 'image',
		path: (id: string, file: { name: string }) => `P/${id}/${file.name}`,
	} satisfies Omit<ScopeConfig, 'accept'>

	// Both sides validate by name, so a `.webp` the scope does not list is a
	// 422 on every converted upload — a wiring bug, caught at import.
	it('rejects a format whose extension accept does not list', () => {
		expect(() =>
			defineScopes({
				photo: {
					...photo,
					accept: ['png', 'jpg'],
					compress: { format: 'image/webp' },
				},
			})
		).toThrow(/renames uploads to \.webp.*Add 'webp' to accept/)
	})

	it('accepts a format the scope lists', () => {
		expect(() =>
			defineScopes({
				photo: {
					...photo,
					accept: ['png', 'jpg', 'webp'],
					compress: { maxWidth: 800, format: 'image/webp' },
				},
			})
		).not.toThrow()
	})

	it('names the formats it supports when handed another one', () => {
		expect(() =>
			defineScopes({
				photo: {
					...photo,
					accept: ['png'],
					compress: { format: 'image/avif' as 'image/webp' },
				},
			})
		).toThrow(/must be one of image\/webp, image\/jpeg, image\/png/)
	})
})

describe('defineScopes cacheControl', () => {
	const scope = {
		accept: ['png'],
		maxBytes: 1 * MB,
		path: (id: string, file: { name: string }) => `P/${id}/${file.name}`,
	} satisfies Omit<ScopeConfig, 'visibility'>

	// A shared cache told to keep a signed response serves it past expiry.
	it('rejects a public directive on a private scope', () => {
		expect(() =>
			defineScopes({
				secret: {
					...scope,
					visibility: 'private',
					cacheControl: 'max-age=600, Public',
				},
			})
		).toThrow(ScopeError)
	})

	it('reads public as a directive, not as a substring of another one', () => {
		expect(() =>
			defineScopes({
				secret: {
					...scope,
					visibility: 'private',
					cacheControl: 'private, max-age=600, x-not-public',
				},
			})
		).not.toThrow()
	})

	it('accepts a private directive on a private scope and anything on a public one', () => {
		expect(() =>
			defineScopes({
				secret: {
					...scope,
					visibility: 'private',
					cacheControl: 'private, max-age=600',
				},
				open: {
					...scope,
					path: (id: string, file: { name: string }) => `Q/${id}/${file.name}`,
					visibility: 'public',
					cacheControl: 'public, max-age=31536000, immutable',
				},
			})
		).not.toThrow()
	})
})

describe('defineScopes naming', () => {
	const named = {
		...base,
		path: (id: string, _file: unknown, name?: string) => `N/${id}/${name}`,
	}

	it('accepts every policy on a path that ends in the name it is handed', () => {
		expect(() =>
			defineScopes({
				original: { ...named, naming: 'original' },
				unique: {
					...named,
					path: (id: string, _file: unknown, name?: string) =>
						`U/${id}/${name}`,
					naming: 'unique',
				},
				readable: {
					...named,
					path: (id: string, _file: unknown, name?: string) =>
						`R/${id}/${name}`,
					naming: 'readable-unique',
				},
			})
		).not.toThrow()
	})

	/**
	 * The id only exists in the segment handed to `path`: a key built from
	 * `file.name` drops it, and the "unique" scope overwrites like any other.
	 */
	it.each(['unique', 'readable-unique'] as const)(
		'refuses %s on a path that builds the key from file.name',
		naming => {
			expect(() =>
				defineScopes({
					docs: {
						...base,
						naming,
						path: (id: string, file: { name: string }) =>
							`D/${id}/${file.name}`,
					},
				})
			).toThrow(/ignores the name/)
		}
	)

	it('leaves a path that reads file.name alone under the original policy', () => {
		expect(() =>
			defineScopes({
				docs: {
					...base,
					naming: 'original',
					path: (id: string, file: { name: string }) => `D/${id}/${file.name}`,
				},
			})
		).not.toThrow()
	})

	it('rejects a policy it does not know', () => {
		expect(() =>
			defineScopes({
				docs: { ...named, naming: 'random' as unknown as 'unique' },
			})
		).toThrow(ScopeError)
	})

	it('derives the replace mode from the name the path is handed', () => {
		const single = { ...named, naming: 'unique' as const }
		expect(hasStableKey(single)).toBe(false)
		expect(resolveReplaceMode(single)).toBe('entity')
		expect(resolveScopePrefix(single, 'e1')).toBe('N/e1')
	})
})

describe('resolveKey — naming', () => {
	const named = defineScopes({
		unique: {
			naming: 'unique',
			path: (id, _file, name) => `U/${id}/${name}`,
			visibility: 'private',
			accept: ['png'],
			maxBytes: 1024,
		},
		readable: {
			naming: 'readable-unique',
			maxFiles: 5,
			path: (id, _file, name) => `R/${id}/${name}`,
			visibility: 'private',
			accept: ['png'],
			maxBytes: 1024,
		},
		original: {
			path: (id, _file, name) => `O/${id}/${name}`,
			visibility: 'private',
			accept: ['png'],
			maxBytes: 1024,
		},
	})

	it('hands path the segment the policy built', () => {
		expect(resolveKey(named, 'unique', 'e1', fileOf('Logo.png'), 'id1')).toBe(
			'U/e1/id1.png'
		)
		expect(
			resolveKey(named, 'readable', 'e1', fileOf('My Logo.png'), 'id1')
		).toBe('R/e1/my-logo-id1.png')
	})

	it('hands an original path the sanitized name', () => {
		expect(
			resolveKey(named, 'original', 'e1', fileOf('Screenshot 4.18 p.m..png'))
		).toBe('O/e1/screenshot-4-18-p-m.png')
	})

	it('never resolves the same key twice for the same name', () => {
		const file = fileOf('receipt.png')

		expect(resolveKey(named, 'readable', 'e1', file)).not.toBe(
			resolveKey(named, 'readable', 'e1', file)
		)
	})
})

describe('ownsKey', () => {
	const image = {
		visibility: 'public' as const,
		accept: ['png' as const],
		maxBytes: 1024,
		category: 'image' as const,
	}

	// The deeper folder wins: a request on the outer scope cannot reach what
	// the inner one holds for the same entity.
	it('gives a key to the scope whose folder holds it most closely', () => {
		const registry = defineScopes({
			files: {
				...image,
				maxFiles: 10,
				path: (id, _f, n) => `Files/${id}/${n}`,
			},
			thumbs: {
				...image,
				maxFiles: 10,
				path: (id, _f, n) => `Files/${id}/thumbs/${n}`,
			},
		})

		expect(ownsKey(registry, 'files', 'u1', 'Files/u1/a.png')).toBe(true)
		expect(ownsKey(registry, 'files', 'u1', 'Files/u1/thumbs/a.png')).toBe(
			false
		)
		expect(ownsKey(registry, 'thumbs', 'u1', 'Files/u1/thumbs/a.png')).toBe(
			true
		)
	})

	it('owns no client key when the scope has no folder', () => {
		const registry = defineScopes({
			flat: { ...image, maxFiles: 10, path: (id, _f, n) => `${id}-${n}` },
		})

		expect(ownsKey(registry, 'flat', 'u1', 'u1-a.png')).toBe(false)
	})

	it('judges the folder by whole segments, never by string prefix', () => {
		const registry = defineScopes({
			docs: { ...image, maxFiles: 10, path: (id, _f, n) => `Docs/${id}/${n}` },
		})

		expect(ownsKey(registry, 'docs', 'u1', 'Docs/u1/a.png')).toBe(true)
		expect(ownsKey(registry, 'docs', 'u1', 'Docs/u10/a.png')).toBe(false)
		expect(ownsKey(registry, 'docs', 'u1', 'Docs/u1/../u10/a.png')).toBe(false)
	})
})
