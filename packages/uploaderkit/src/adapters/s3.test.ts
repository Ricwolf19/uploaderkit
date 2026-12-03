import type {
	ListObjectsV2CommandOutput,
	PutObjectCommand,
	S3Client,
	S3ClientConfig,
} from '@aws-sdk/client-s3'
import { describe, expect, it, vi } from 'vitest'

import { createS3Provider } from './s3'

// ─── Against a mocked client: what the adapter asks S3 for ──────────────────

const mockedClient = (answer: () => unknown = () => ({})) => {
	const send = vi.fn(async (_command: PutObjectCommand) => answer())
	return { client: { send } as unknown as S3Client, send }
}

const input = {
	key: 'Photos/b1/storefront.webp',
	body: new Uint8Array([1, 2, 3]),
	contentType: 'image/webp',
	visibility: 'public' as const,
}

describe('s3 provider — put', () => {
	const setup = () => {
		const { client, send } = mockedClient()
		const provider = createS3Provider({
			client,
			bucket: 'media',
			// Public: the private branch would presign against a real client.
			publicUrl: key => `https://cdn.test/${key}`,
		})
		return { provider, sent: () => send.mock.calls[0]![0].input }
	}

	it('sends cacheControl as the object CacheControl', async () => {
		const { provider, sent } = setup()

		await provider.put({
			...input,
			cacheControl: 'public, max-age=31536000, immutable',
		})

		expect(sent()).toMatchObject({
			Key: 'Photos/b1/storefront.webp',
			CacheControl: 'public, max-age=31536000, immutable',
		})
	})

	it("leaves the bucket's default alone when the scope sets none", async () => {
		const { provider, sent } = setup()

		await provider.put(input)

		expect(sent()).not.toHaveProperty('CacheControl')
	})

	// B2 and R2 have bucket-level visibility only and refuse an object ACL;
	// an encryption header the backend does not offer fails the put.
	it('asks for no per-object ACL and no server-side encryption', async () => {
		const { provider, sent } = setup()

		await provider.put({ ...input, metadata: { scope: 'photo' } })

		expect(Object.keys(sent()).sort()).toEqual([
			'Body',
			'Bucket',
			'ContentType',
			'Key',
			'Metadata',
		])
	})

	it('refuses a public upload without a publicUrl instead of guessing one', async () => {
		const { client } = mockedClient()
		const provider = createS3Provider({ client, bucket: 'media' })

		await expect(provider.put(input)).rejects.toThrow(/publicUrl/)
	})
})

describe('s3 provider — publicUrl', () => {
	const urlOf = async (
		publicUrl: string | ((key: string) => string),
		key: string
	) => {
		const { client } = mockedClient()
		const provider = createS3Provider({ client, bucket: 'media', publicUrl })
		return (await provider.put({ ...input, key })).url
	}

	it('appends the key to a base url, one encoded segment at a time', async () => {
		expect(
			await urlOf(
				'https://f004.backblazeb2.com/file/media/',
				'Users/u1/My photo #1.webp'
			)
		).toBe(
			'https://f004.backblazeb2.com/file/media/Users/u1/My%20photo%20%231.webp'
		)
	})

	it('hands a function the raw key', async () => {
		expect(
			await urlOf(key => `https://cdn.test/${key}`, 'Users/u1/a b.webp')
		).toBe('https://cdn.test/Users/u1/a b.webp')
	})
})

describe('s3 provider — list', () => {
	const page = (
		keys: string[],
		next?: string
	): Partial<ListObjectsV2CommandOutput> => ({
		Contents: keys.map(Key => ({ Key, Size: 1 })),
		IsTruncated: next !== undefined,
		...(next ? { NextContinuationToken: next } : {}),
	})

	// The sweep deletes what `list` returns: a listing cut at the first 1000
	// keys would leave the rest of the entity behind.
	it('follows the continuation token through every page', async () => {
		const pages = [page(['a/1', 'a/2'], 't1'), page(['a/3'], 't2'), page([])]
		const { client, send } = mockedClient(() => pages.shift())
		const provider = createS3Provider({ client, bucket: 'media' })

		const listed = await provider.list('a/')

		expect(listed.map(object => object.key)).toEqual(['a/1', 'a/2', 'a/3'])
		expect(send.mock.calls.map(([command]) => command.input)).toEqual([
			{ Bucket: 'media', Prefix: 'a/' },
			{ Bucket: 'media', Prefix: 'a/', ContinuationToken: 't1' },
			{ Bucket: 'media', Prefix: 'a/', ContinuationToken: 't2' },
		])
	})
})

// ─── On the wire: what a built client actually sends ────────────────────────

type CapturedRequest = {
	hostname: string
	path: string
	headers: Record<string, string>
}

/** A real `S3Client` whose transport records each request instead of sending it. */
const wire = (config: S3ClientConfig) => {
	const requests: CapturedRequest[] = []
	const requestHandler = {
		handle: async (request: CapturedRequest) => {
			requests.push(request)
			return {
				response: { statusCode: 200, headers: {}, body: new Uint8Array() },
			}
		},
	}
	const provider = createS3Provider({
		client: {
			credentials: { accessKeyId: 'KEYID', secretAccessKey: 'SECRET' },
			...config,
			requestHandler: requestHandler as S3ClientConfig['requestHandler'],
		},
		bucket: 'media',
		publicUrl: 'https://f004.backblazeb2.com/file/media',
	})
	const sent = () => requests.at(-1)!
	const headerNames = () =>
		Object.keys(sent().headers).map(h => h.toLowerCase())
	return { provider, sent, headerNames }
}

const B2 = {
	endpoint: 'https://s3.us-west-004.backblazeb2.com',
	region: 'us-west-004',
} satisfies S3ClientConfig

describe('s3 provider — built from a config', () => {
	it('signs with the credentials and region it was handed, at the endpoint it was handed', async () => {
		const { provider, sent } = wire(B2)

		await provider.put(input)

		expect(sent().hostname).toBe('media.s3.us-west-004.backblazeb2.com')
		expect(sent().path).toBe('/Photos/b1/storefront.webp')
		expect(sent().headers.authorization).toMatch(
			/Credential=KEYID\/\d{8}\/us-west-004\/s3\/aws4_request/
		)
	})

	it('puts the bucket in the path under forcePathStyle (MinIO)', async () => {
		const { provider, sent } = wire({ ...B2, forcePathStyle: true })

		await provider.put(input)

		expect(sent().hostname).toBe('s3.us-west-004.backblazeb2.com')
		expect(sent().path).toBe('/media/Photos/b1/storefront.webp')
	})

	// The SDK's default adds `x-amz-checksum-crc32` to every put, which
	// S3-compatible APIs have refused as an unsupported header. A custom
	// endpoint opts out.
	it('sends no checksum, ACL or encryption header to a custom endpoint', async () => {
		const { provider, headerNames } = wire(B2)

		await provider.put({ ...input, cacheControl: 'public, max-age=60' })

		const names = headerNames()
		expect(names).toContain('cache-control')
		expect(names.filter(name => /checksum|acl|server-side/.test(name))).toEqual(
			[]
		)
	})

	it('signs reads without the checksum-mode parameter', async () => {
		const { provider } = wire(B2)

		const url = new URL(
			await provider.signedUrl!('Docs/d1/deed.pdf', { expiresIn: 60 })
		)

		expect(url.host).toBe('media.s3.us-west-004.backblazeb2.com')
		expect(url.searchParams.get('X-Amz-Credential')).toMatch(
			/^KEYID\/\d{8}\/us-west-004\//
		)
		expect([...url.searchParams.keys()]).not.toContain('x-amz-checksum-mode')
	})

	it('keeps a checksum mode the config names itself', async () => {
		const { provider, headerNames } = wire({
			...B2,
			requestChecksumCalculation: 'WHEN_SUPPORTED',
		})

		await provider.put(input)

		expect(headerNames()).toContain('x-amz-checksum-crc32')
	})

	it("leaves AWS itself on the SDK's own checksum defaults", async () => {
		const { provider, sent, headerNames } = wire({ region: 'us-east-1' })

		await provider.put(input)

		expect(sent().hostname).toBe('media.s3.us-east-1.amazonaws.com')
		expect(headerNames()).toContain('x-amz-checksum-crc32')
	})
})
