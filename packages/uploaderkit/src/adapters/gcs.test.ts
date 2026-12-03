import type { Bucket } from '@google-cloud/storage'
import { describe, expect, it, vi } from 'vitest'

import { createGcsProvider } from './gcs'

/** Just enough of a `Bucket` to watch what `put` asks GCS to store. */
const fakeBucket = (name: string) => {
	const save = vi.fn(async () => undefined)
	const bucket = {
		name,
		file: vi.fn(() => ({ save, makePublic: vi.fn(async () => undefined) })),
	}
	return { bucket: bucket as unknown as Bucket, save }
}

const setup = () => {
	const publicBucket = fakeBucket('pub')
	const privateBucket = fakeBucket('priv')
	const provider = createGcsProvider({
		publicBucket: publicBucket.bucket,
		privateBucket: privateBucket.bucket,
	})
	return { provider, save: privateBucket.save }
}

const input = {
	key: 'Docs/c1/a.pdf',
	body: new Uint8Array([1, 2, 3]),
	contentType: 'application/pdf',
	// Private: the public branch probes the url over the network once.
	visibility: 'private' as const,
	metadata: { scope: 'docs' },
}

describe('gcs provider — put', () => {
	// Object metadata, not a custom tag: only there does GCS serve it back as
	// the `Cache-Control` header.
	it('stores cacheControl as object metadata', async () => {
		const { provider, save } = setup()

		await provider.put({ ...input, cacheControl: 'private, max-age=600' })

		expect(save).toHaveBeenCalledWith(expect.any(Buffer), {
			contentType: 'application/pdf',
			resumable: false,
			metadata: {
				metadata: { scope: 'docs' },
				cacheControl: 'private, max-age=600',
			},
		})
	})

	it("leaves the bucket's default alone when the scope sets none", async () => {
		const { provider, save } = setup()

		await provider.put(input)

		expect(save).toHaveBeenCalledWith(expect.any(Buffer), {
			contentType: 'application/pdf',
			resumable: false,
			metadata: { metadata: { scope: 'docs' } },
		})
	})
})
