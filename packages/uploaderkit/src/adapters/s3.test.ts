import type {
	ListObjectsV2CommandOutput,
	PutObjectCommand,
	S3Client,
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
