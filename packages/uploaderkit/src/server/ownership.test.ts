import { Writable } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { createMemoryProvider } from '../adapters/memory'
import { MB } from '../constants'
import { DEFAULT_LABELS } from '../labels'
import { defineScopes } from '../scopes'
import type { FileLike } from '../types'
import { createExpressStorageHandlers } from './express'
import { createNextStorageHandlers } from './next'
import { createStorage } from './storage'

// Two scopes of one user, one folder inside the other's: the avatar's folder
// (`Users/{id}`) contains the documents folder, which is exactly the overlap a
// cross-scope request would exploit.
const scopes = defineScopes({
	avatar: {
		path: id => `Users/${id}/avatar`,
		visibility: 'private',
		accept: ['png'],
		maxBytes: MB,
		category: 'image',
	},
	documents: {
		maxFiles: 10,
		keepOnRemove: true,
		path: (id, _file, name) => `Users/${id}/documents/${name}`,
		visibility: 'private',
		accept: ['pdf'],
		maxBytes: MB,
		category: 'pdf',
	},
})

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const fileOf = (name: string, bytes: number[]): FileLike => ({
	name,
	size: bytes.length,
	type: name.endsWith('.pdf') ? 'application/pdf' : 'image/png',
	arrayBuffer: async () => new Uint8Array(bytes).buffer,
})

const seed = async () => {
	const provider = createMemoryProvider()
	const storage = createStorage({ scopes, provider })
	for (const entityId of ['u1', 'u2', 'u10']) {
		await storage.upload({
			scope: 'avatar',
			entityId,
			file: fileOf('me.png', PNG),
		})
		await storage.upload({
			scope: 'documents',
			entityId,
			file: fileOf('deed.pdf', PDF),
		})
	}
	const touched = {
		get: vi.spyOn(provider, 'get'),
		delete: vi.spyOn(provider, 'delete'),
		signedUrl: vi.spyOn(provider, 'signedUrl'),
	}
	const untouched = () => {
		expect(touched.get).not.toHaveBeenCalled()
		expect(touched.delete).not.toHaveBeenCalled()
		expect(touched.signedUrl).not.toHaveBeenCalled()
	}
	return { storage, provider, untouched }
}

type Attempt = { scope: string; entityId: string; key: string }

// Every way a client could point a key past its own entity and scope. Each
// rides a request whose `authorize` already said yes to (scope, entityId).
const REFUSED: [string, Attempt][] = [
	[
		"another entity's key",
		{ scope: 'documents', entityId: 'u1', key: 'Users/u2/documents/deed.pdf' },
	],
	[
		'a key that does not exist',
		{ scope: 'documents', entityId: 'u1', key: 'Users/u2/documents/none.pdf' },
	],
	[
		'.. traversal',
		{
			scope: 'documents',
			entityId: 'u1',
			key: 'Users/u1/documents/../../u2/documents/deed.pdf',
		},
	],
	[
		'percent-encoded dots',
		{
			scope: 'documents',
			entityId: 'u1',
			key: 'Users/u1/documents/%2e%2e/%2e%2e/u2/documents/deed.pdf',
		},
	],
	[
		'double-encoded dots',
		{
			scope: 'documents',
			entityId: 'u1',
			key: 'Users/u1/documents/%252e%252e/%252e%252e/u2/documents/deed.pdf',
		},
	],
	[
		'an encoded separator',
		{
			scope: 'documents',
			entityId: 'u1',
			key: 'Users/u1/documents/..%2F..%2Fu2%2Fdocuments%2Fdeed.pdf',
		},
	],
	[
		'a sibling prefix (u1 vs u10)',
		{ scope: 'avatar', entityId: 'u1', key: 'Users/u10/avatar' },
	],
	[
		"the same user's key in another scope",
		{ scope: 'avatar', entityId: 'u1', key: 'Users/u1/documents/deed.pdf' },
	],
	[
		'the avatar through the documents scope',
		{ scope: 'documents', entityId: 'u1', key: 'Users/u1/avatar' },
	],
	[
		'a leading slash',
		{ scope: 'documents', entityId: 'u1', key: '/Users/u1/documents/deed.pdf' },
	],
	[
		'an absolute url',
		{
			scope: 'documents',
			entityId: 'u1',
			key: 'https://bucket.test/Users/u1/documents/deed.pdf',
		},
	],
	[
		'the folder itself',
		{ scope: 'documents', entityId: 'u1', key: 'Users/u1/documents/' },
	],
	[
		'an entity id that is a path',
		{
			scope: 'documents',
			entityId: 'u1/..',
			key: 'Users/u2/documents/deed.pdf',
		},
	],
]

const OWN: [string, Attempt][] = [
	[
		'a document',
		{ scope: 'documents', entityId: 'u1', key: 'Users/u1/documents/deed.pdf' },
	],
	['the avatar', { scope: 'avatar', entityId: 'u1', key: 'Users/u1/avatar' }],
]

const unauthorized = { message: DEFAULT_LABELS.unauthorized }

describe('storage — keys named with an entity', () => {
	it.each(REFUSED)(
		'refuses %s with 401, before the provider',
		async (_, attempt) => {
			const { storage, untouched } = await seed()

			for (const call of [
				() => storage.read(attempt),
				() => storage.readStream(attempt),
				() => storage.remove(attempt),
				() => storage.signedUrl(attempt),
			]) {
				await expect((async () => call())()).rejects.toMatchObject({
					status: 401,
					message: unauthorized.message,
				})
			}
			untouched()
		}
	)

	it.each(OWN)('serves its own %s', async (_, attempt) => {
		const { storage } = await seed()

		expect((await storage.read(attempt)).byteLength).toBeGreaterThan(0)
		await expect(storage.signedUrl(attempt)).resolves.toContain(attempt.key)
	})

	it('leaves a key without an entity to the server code that derived it', async () => {
		const { storage } = await seed()

		await expect(
			storage.read({ scope: 'avatar', key: 'Users/u2/avatar' })
		).resolves.toBeInstanceOf(Uint8Array)
	})
})

describe('next handlers — client-sent keys', () => {
	const setup = async () => {
		const seeded = await seed()
		const handlers = createNextStorageHandlers(seeded.storage, {
			authorize: async () => ({ userId: 'u1' }),
		})
		const context = ({ scope, entityId }: Attempt) => ({
			params: Promise.resolve({ scope, entityId }),
		})
		const query = ({ key }: Attempt) =>
			`https://app.test/api/storage?key=${encodeURIComponent(key)}`
		const send = (attempt: Attempt) => [
			handlers.remove(
				new Request('https://app.test/api/storage', {
					method: 'DELETE',
					body: JSON.stringify({ key: attempt.key }),
				}),
				context(attempt)
			),
			handlers.view(new Request(query(attempt)), context(attempt)),
			handlers.signedUrl(new Request(query(attempt)), context(attempt)),
		]
		return { ...seeded, send }
	}

	it.each(REFUSED)('answers %s the 401 authorize does', async (_, attempt) => {
		const { send, untouched } = await setup()

		for (const response of await Promise.all(send(attempt))) {
			expect(response.status).toBe(401)
			expect(await response.json()).toEqual(unauthorized)
		}
		untouched()
	})

	// The raw query, decoded by the platform: `%2e%2e` arrives as `..`.
	it('refuses traversal that arrives encoded in the url', async () => {
		const { storage, untouched } = await seed()
		const handlers = createNextStorageHandlers(storage, {
			authorize: async () => ({ userId: 'u1' }),
		})

		const response = await handlers.view(
			new Request(
				'https://app.test/api/storage?key=Users/u1/documents/%2e%2e/%2e%2e/u2/documents/deed.pdf'
			),
			{ params: Promise.resolve({ scope: 'documents', entityId: 'u1' }) }
		)

		expect(response.status).toBe(401)
		untouched()
	})

	it('still serves, signs and removes an own key', async () => {
		const { send } = await setup()
		const [removed, viewed, signed] = await Promise.all(
			send({ scope: 'avatar', entityId: 'u1', key: 'Users/u1/avatar' })
		)

		expect(viewed!.status).toBe(200)
		expect(signed!.status).toBe(200)
		expect(removed!.status).toBe(200)
	})
})

describe('express handlers — client-sent keys', () => {
	const responder = () => {
		const answer = { status: 0, body: undefined as unknown }
		const res = Object.assign(
			new Writable({
				write: (_chunk, _encoding, done) => done(),
			}),
			{
				status: (code: number) => {
					answer.status = code
					return res
				},
				json: (body: unknown) => {
					answer.body = body
				},
				setHeader: () => res,
				send: () => res,
			}
		)
		return { res, answer }
	}

	const setup = async () => {
		const seeded = await seed()
		const handlers = createExpressStorageHandlers(seeded.storage, {
			authorize: async () => ({ userId: 'u1' }),
		})
		const run = async (
			handler: 'remove' | 'view' | 'signedUrl',
			{ scope, entityId, key }: Attempt
		) => {
			const { res, answer } = responder()
			await handlers[handler](
				{ params: { scope, entityId }, body: { key }, query: { key } },
				res as unknown as Parameters<(typeof handlers)['view']>[1]
			)
			return answer
		}
		return { ...seeded, run }
	}

	it.each(REFUSED)('answers %s the 401 authorize does', async (_, attempt) => {
		const { run, untouched } = await setup()

		for (const handler of ['remove', 'view', 'signedUrl'] as const) {
			expect(await run(handler, attempt)).toEqual({
				status: 401,
				body: unauthorized,
			})
		}
		untouched()
	})

	it('still signs and removes an own key', async () => {
		const { run } = await setup()
		const own = { scope: 'avatar', entityId: 'u1', key: 'Users/u1/avatar' }

		expect((await run('signedUrl', own)).status).toBe(200)
		expect(await run('remove', own)).toEqual({
			status: 200,
			body: { deleted: true },
		})
	})
})
