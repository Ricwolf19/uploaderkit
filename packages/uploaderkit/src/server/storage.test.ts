import { describe, expect, it, vi } from 'vitest'

import { createMemoryProvider } from '../adapters/memory'
import { MB } from '../constants'
import { getMimeType } from '../file'
import { defineScopes } from '../scopes'
import { ScopeError } from '../scopes'
import type { CryptoHooks, FileLike } from '../types'
import { createStorage, StorageRequestError } from './storage'

// The registry every case below runs against: a public scope with a stable key,
// a private encrypted one whose key carries the file name, and their
// entity-level twins — enough shape to exercise replace, sweep and crypto.
const testScopes = defineScopes({
	'user-avatar': {
		path: userId => `Users/${userId}/avatar`,
		visibility: 'public',
		accept: ['png', 'jpg', 'jpeg', 'webp'],
		maxBytes: 5 * MB,
		category: 'image',
		compress: { maxWidth: 512, quality: 0.8, stripExif: true },
	},
	'user-documents': {
		maxFiles: 10,
		path: (userId, file) => `Users/${userId}/documents/${file.name}`,
		visibility: 'private',
		accept: ['pdf'],
		maxBytes: 20 * MB,
		category: 'pdf',
		encrypt: true,
	},
	'company-identity': {
		maxFiles: 8,
		path: (companyId, file) => `Companies/${companyId}/identity/${file.name}`,
		visibility: 'public',
		accept: ['png', 'jpg', 'jpeg', 'webp', 'svg'],
		maxBytes: 5 * MB,
		category: 'image',
	},
	'company-documents': {
		maxFiles: 10,
		path: (companyId, file) => `Companies/${companyId}/documents/${file.name}`,
		visibility: 'private',
		accept: ['pdf'],
		maxBytes: 20 * MB,
		category: 'pdf',
		encrypt: true,
	},
})

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46]
const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const fileOf = (name: string, bytes: number[]): FileLike => ({
	name,
	size: bytes.length,
	type: getMimeType(name),
	arrayBuffer: async () => new Uint8Array(bytes).buffer,
})

// XOR "cipher": worthless as crypto, perfect for asserting that encrypt and
// decrypt actually ran — the stored bytes must differ, the read bytes must not.
const xorCrypto: CryptoHooks = {
	encrypt: data => data.map(byte => byte ^ 0x55),
	decrypt: data => data.map(byte => byte ^ 0x55),
}

const viewPath = ({
	scope,
	entityId,
	key,
}: {
	scope: string
	entityId: string
	key: string
}) => `/storage/${scope}/${entityId}/view?key=${encodeURIComponent(key)}`

const setup = () => {
	const provider = createMemoryProvider()
	const storage = createStorage({
		scopes: testScopes,
		provider,
		crypto: xorCrypto,
		encryptedUrl: viewPath,
	})
	return { provider, storage }
}

describe('createStorage — boot guards', () => {
	it('refuses encrypted scopes without an injected cipher', () => {
		expect(() =>
			createStorage({
				scopes: testScopes,
				provider: createMemoryProvider(),
				encryptedUrl: viewPath,
			})
		).toThrow(ScopeError)
	})

	it('refuses encrypted scopes without a view url — signed urls serve ciphertext', () => {
		expect(() =>
			createStorage({
				scopes: testScopes,
				provider: createMemoryProvider(),
				crypto: xorCrypto,
			})
		).toThrow(/encryptedUrl/)
	})
})

describe('createStorage — upload', () => {
	it('stores a private document encrypted and points its url at the view route', async () => {
		const { provider, storage } = setup()
		const raw = PDF_HEADER

		const stored = await storage.upload({
			scope: 'company-documents',
			entityId: 'c1',
			file: fileOf('acta.pdf', raw),
			uploadedBy: 'u9',
		})

		expect(stored.key).toBe('Companies/c1/documents/acta.pdf')
		// Never a bucket/signed url: the object is ciphertext — only the app's
		// authenticated view endpoint can serve it readable.
		expect(stored.url).toBe(
			'/storage/company-documents/c1/view?key=Companies%2Fc1%2Fdocuments%2Facta.pdf'
		)
		expect(stored.uploadedBy).toBe('u9')
		expect(stored.checksum).toMatch(/^[0-9a-f]{64}$/)

		const object = provider.objects.get(stored.key)!
		// Ciphertext on disk, opaque MIME so nothing tries to render it.
		expect([...object.body]).not.toEqual(raw)
		expect(object.contentType).toBe('application/octet-stream')

		// read() undoes the cipher.
		const bytes = await storage.read({
			scope: 'company-documents',
			key: stored.key,
		})
		expect([...bytes]).toEqual(raw)
	})

	it('stores a public image untouched with a direct url', async () => {
		const { provider, storage } = setup()

		const stored = await storage.upload({
			scope: 'user-avatar',
			entityId: 'u1',
			file: fileOf('me.png', PNG_HEADER),
		})

		// The public url carries a content-derived token: the key is stable, so
		// without it a re-upload of the same name would keep serving the cached
		// bytes forever.
		expect(stored.url).toMatch(/^memory:\/\/Users\/u1\/avatar\?v=[0-9a-f]{16}$/)
		const object = provider.objects.get('Users/u1/avatar')!
		expect([...object.body]).toEqual(PNG_HEADER)
		expect(object.contentType).toBe('image/png')
	})

	it('re-validates on the server and rejects with 422', async () => {
		const { storage } = setup()
		await expect(
			storage.upload({
				scope: 'company-documents',
				entityId: 'c1',
				file: fileOf('foto.png', PNG_HEADER),
			})
		).rejects.toMatchObject({ name: 'StorageRequestError', status: 422 })
	})

	it("hands the scope's cacheControl to the provider, and nothing when unset", async () => {
		const scopes = defineScopes({
			photo: {
				path: (id, file) => `Photos/${id}/${file.name}`,
				visibility: 'public',
				accept: ['png'],
				maxBytes: 1024,
				cacheControl: 'public, max-age=31536000, immutable',
			},
			plain: {
				path: (id, file) => `Plain/${id}/${file.name}`,
				visibility: 'public',
				accept: ['png'],
				maxBytes: 1024,
			},
		})
		const provider = createMemoryProvider()
		const put = vi.spyOn(provider, 'put')
		const storage = createStorage({ scopes, provider })

		await storage.upload({
			scope: 'photo',
			entityId: 'b1',
			file: fileOf('storefront.png', PNG_HEADER),
		})
		await storage.upload({
			scope: 'plain',
			entityId: 'b1',
			file: fileOf('storefront.png', PNG_HEADER),
		})

		expect(put.mock.calls[0]![0]).toMatchObject({
			cacheControl: 'public, max-age=31536000, immutable',
		})
		expect(put.mock.calls[1]![0]).not.toHaveProperty('cacheControl')
	})

	it('answers 404 for a scope that does not exist', async () => {
		const { storage } = setup()
		await expect(
			storage.upload({
				scope: 'nope',
				entityId: 'c1',
				file: fileOf('acta.pdf', PDF_HEADER),
			})
		).rejects.toBeInstanceOf(StorageRequestError)
	})
})

describe('createStorage — signed urls and deletion', () => {
	it('signs private objects and refuses to sign public ones', async () => {
		const { storage } = setup()
		const stored = await storage.upload({
			scope: 'company-documents',
			entityId: 'c1',
			file: fileOf('acta.pdf', PDF_HEADER),
		})

		await expect(
			storage.signedUrl({ scope: 'company-documents', key: stored.key })
		).resolves.toContain('expires=300')

		await expect(() =>
			storage.signedUrl({ scope: 'user-avatar', key: 'Users/u1/avatar' })
		).toThrow(ScopeError)
	})

	it('removes an object', async () => {
		const { provider, storage } = setup()
		const stored = await storage.upload({
			scope: 'company-documents',
			entityId: 'c1',
			file: fileOf('acta.pdf', PDF_HEADER),
		})

		await expect(
			storage.remove({ scope: 'company-documents', key: stored.key })
		).resolves.toBe(true)
		expect(provider.objects.has(stored.key)).toBe(false)
	})
})

describe('replace', () => {
	const scopes = defineScopes({
		// Key carries the file name and holds one file: every upload must leave
		// the folder with exactly the object just written.
		logo: {
			path: (id: string, file: FileLike) => `Entities/${id}/logo/${file.name}`,
			visibility: 'public',
			accept: ['png'],
			maxBytes: 1024 * 1024,
		},
		// History: the server must refuse to destroy its objects.
		archivo: {
			path: (id: string, file: FileLike) =>
				`Entities/${id}/archivo/${file.name}`,
			visibility: 'public',
			accept: ['pdf'],
			maxBytes: 1024 * 1024,
			maxFiles: 10,
			keepOnRemove: true,
		},
		// A collection: the file name is part of the key on purpose.
		expediente: {
			path: (id: string, file: FileLike) =>
				`Entities/${id}/expediente/${file.name}`,
			visibility: 'public',
			accept: ['pdf'],
			maxBytes: 1024 * 1024,
			maxFiles: 10,
		},
	})

	const storageOf = () =>
		createStorage({ scopes, provider: createMemoryProvider() })

	it('leaves no orphan when the file name changes', async () => {
		const storage = storageOf()
		await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('old.png', PNG_HEADER),
		})
		await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('new.png', PNG_HEADER),
		})

		const stored = await storage.list('Entities/e1/logo')
		expect(stored.map(object => object.key)).toEqual([
			'Entities/e1/logo/new.png',
		])
	})

	it('never reaches another entity', async () => {
		const storage = storageOf()
		await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('a.png', PNG_HEADER),
		})
		await storage.upload({
			scope: 'logo',
			entityId: 'e2',
			file: fileOf('b.png', PNG_HEADER),
		})

		expect(await storage.list('Entities/e1/logo')).toHaveLength(1)
		expect(await storage.list('Entities/e2/logo')).toHaveLength(1)
	})

	// A provider lists by raw string: `Users/u1` alone also matches
	// `Users/u10/…`, so the sweep must judge the folder by whole segments.
	it('never reaches an entity whose id starts with this one', async () => {
		const scopes = defineScopes({
			avatar: {
				path: (id, file) => `Users/${id}/${file.name}`,
				visibility: 'public',
				accept: ['png'],
				maxBytes: 1024 * 1024,
			},
		})
		const storage = createStorage({ scopes, provider: createMemoryProvider() })
		await storage.upload({
			scope: 'avatar',
			entityId: 'u10',
			file: fileOf('ten.png', PNG_HEADER),
		})

		const { replaced } = await storage.upload({
			scope: 'avatar',
			entityId: 'u1',
			file: fileOf('one.png', PNG_HEADER),
		})

		expect(replaced).toEqual([])
		expect((await storage.list('Users/')).map(object => object.key)).toEqual([
			'Users/u10/ten.png',
			'Users/u1/one.png',
		])
	})

	it('never reaches a sibling folder whose name starts with this one', async () => {
		const scopes = defineScopes({
			logo: {
				path: (id, file) => `Entities/${id}/logo/${file.name}`,
				visibility: 'public',
				accept: ['png'],
				maxBytes: 1024 * 1024,
			},
			logos: {
				maxFiles: 10,
				path: (id, file) => `Entities/${id}/logos/${file.name}`,
				visibility: 'public',
				accept: ['png'],
				maxBytes: 1024 * 1024,
			},
		})
		const storage = createStorage({ scopes, provider: createMemoryProvider() })
		await storage.upload({
			scope: 'logos',
			entityId: 'e1',
			file: fileOf('kept.png', PNG_HEADER),
		})

		await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('logo.png', PNG_HEADER),
		})

		expect(await storage.list('Entities/e1/logos/')).toHaveLength(1)
	})

	it('never reaches a sibling scope of the same entity', async () => {
		const storage = storageOf()
		await storage.upload({
			scope: 'expediente',
			entityId: 'e1',
			file: fileOf('acta.pdf', PDF_HEADER),
		})
		await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('logo.png', PNG_HEADER),
		})

		expect(await storage.list('Entities/e1/expediente')).toHaveLength(1)
	})

	it('reports the keys it removed so the app can drop them', async () => {
		const storage = storageOf()
		const first = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('old.png', PNG_HEADER),
		})
		expect(first.replaced).toEqual([])

		const second = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('new.png', PNG_HEADER),
		})
		expect(second.replaced).toEqual(['Entities/e1/logo/old.png'])
	})

	it('replaces the bytes when the same name carries new content', async () => {
		const storage = storageOf()
		const original = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('avatar.png', PNG_HEADER),
		})
		const recropped = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('avatar.png', [...PNG_HEADER, 0x01, 0x02, 0x03]),
		})

		// One object, same key — and a URL that changed, or every browser and
		// CDN would keep serving the first crop.
		expect(await storage.list('Entities/e1/logo')).toHaveLength(1)
		expect(recropped.key).toBe(original.key)
		expect(recropped.checksum).not.toBe(original.checksum)
		expect(recropped.url).not.toBe(original.url)
	})

	it('keeps the URL stable when the content did not change', async () => {
		const storage = storageOf()
		const first = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('avatar.png', PNG_HEADER),
		})
		const again = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('avatar.png', PNG_HEADER),
		})
		expect(again.url).toBe(first.url)
	})

	it('accumulates in a collection scope', async () => {
		const storage = storageOf()
		await storage.upload({
			scope: 'expediente',
			entityId: 'e1',
			file: fileOf('a.pdf', PDF_HEADER),
		})
		await storage.upload({
			scope: 'expediente',
			entityId: 'e1',
			file: fileOf('b.pdf', PDF_HEADER),
		})

		expect(await storage.list('Entities/e1/expediente')).toHaveLength(2)
	})
})

describe('remove and the keepOnRemove contract', () => {
	const scopes = defineScopes({
		logo: {
			path: (id: string, file: FileLike) => `Entities/${id}/logo/${file.name}`,
			visibility: 'public',
			accept: ['png'],
			maxBytes: 1024 * 1024,
		},
		archivo: {
			path: (id: string, file: FileLike) =>
				`Entities/${id}/archivo/${file.name}`,
			visibility: 'public',
			accept: ['pdf'],
			maxBytes: 1024 * 1024,
			maxFiles: 10,
			keepOnRemove: true,
		},
	})

	it('deletes the object for an ordinary scope', async () => {
		const provider = createMemoryProvider()
		const storage = createStorage({ scopes, provider })
		const stored = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('logo.png', PNG_HEADER),
		})

		const deleted = await storage.remove({ scope: 'logo', key: stored.key })

		expect(deleted).toBe(true)
		await expect(provider.get(stored.key)).rejects.toThrow()
	})

	it('refuses to destroy a history scope, whatever any client asks', async () => {
		const provider = createMemoryProvider()
		const storage = createStorage({ scopes, provider })
		const stored = await storage.upload({
			scope: 'archivo',
			entityId: 'e1',
			file: fileOf('acta.pdf', PDF_HEADER),
		})

		const deleted = await storage.remove({ scope: 'archivo', key: stored.key })

		expect(deleted).toBe(false)
		await expect(provider.get(stored.key)).resolves.toBeDefined()
	})
})

describe('naming', () => {
	const scopes = defineScopes({
		// One file, unique keys: the sweep still removes the one it replaced.
		logo: {
			naming: 'unique',
			path: (id, _file, name) => `Entities/${id}/logo/${name}`,
			visibility: 'public',
			accept: ['png'],
			maxBytes: 1024 * 1024,
		},
		// A collection browsed by name: the receipts two people upload as
		// `invoice.pdf` must both survive.
		receipts: {
			naming: 'readable-unique',
			maxFiles: 10,
			path: (id, _file, name) => `Entities/${id}/receipts/${name}`,
			visibility: 'public',
			accept: ['pdf'],
			maxBytes: 1024 * 1024,
		},
	})

	const storageOf = () =>
		createStorage({ scopes, provider: createMemoryProvider() })

	it('gives a re-upload under the same name a new key and keeps the name the user chose', async () => {
		const storage = storageOf()
		const first = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('Final Logo.png', PNG_HEADER),
		})
		const second = await storage.upload({
			scope: 'logo',
			entityId: 'e1',
			file: fileOf('Final Logo.png', [...PNG_HEADER, 0x01]),
		})

		expect(first.key).toMatch(/^Entities\/e1\/logo\/[0-9a-z]{12}\.png$/)
		expect(second.key).not.toBe(first.key)
		expect(second.fileName).toBe('Final Logo.png')
		expect(second.replaced).toEqual([first.key])
		expect(
			(await storage.list('Entities/e1/logo')).map(object => object.key)
		).toEqual([second.key])
	})

	it('keeps two same-named files of a collection apart', async () => {
		const storage = storageOf()
		const first = await storage.upload({
			scope: 'receipts',
			entityId: 'po1',
			file: fileOf('invoice.pdf', PDF_HEADER),
		})
		const second = await storage.upload({
			scope: 'receipts',
			entityId: 'po1',
			file: fileOf('invoice.pdf', PDF_HEADER),
		})

		expect(first.key).toMatch(
			/^Entities\/po1\/receipts\/invoice-[0-9a-z]{12}\.pdf$/
		)
		expect(second.key).not.toBe(first.key)
		expect(await storage.list('Entities/po1/receipts')).toHaveLength(2)
	})
})
