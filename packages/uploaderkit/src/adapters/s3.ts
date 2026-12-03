import {
	DeleteObjectCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
	type S3ClientConfig,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import type { StorageProvider } from '../types'

export type S3ProviderOptions = {
	/**
	 * The `S3Client` to talk through, or the config to build one — `endpoint`,
	 * `region`, `credentials`, `forcePathStyle`, anything `S3ClientConfig`
	 * takes. Credentials passed here win over the environment's.
	 *
	 * A config with a custom `endpoint` (B2, R2, MinIO, Wasabi) is built with
	 * `requestChecksumCalculation` and `responseChecksumValidation` set to
	 * `'WHEN_REQUIRED'`, unless it names its own: the SDK's default sends
	 * `x-amz-checksum-*` headers some S3-compatible APIs reject. A client you
	 * build yourself is used as is.
	 */
	client: S3Client | S3ClientConfig
	bucket: string
	/**
	 * Where a public object is served from — required before the first
	 * `visibility: 'public'` upload, since modern buckets block per-object
	 * ACLs and the adapter cannot invent a stable public URL on its own.
	 *
	 * A string is a base URL the key is appended to, each segment
	 * percent-encoded: a CDN, an R2 public domain, or Backblaze B2's
	 * `https://f004.backblazeb2.com/file/<bucket>`. A function maps the raw
	 * key itself.
	 */
	publicUrl?: string | ((key: string) => string)
}

/**
 * What the SDK sends by default since early 2025 (`x-amz-checksum-crc32` on
 * every put, `x-amz-checksum-mode` on every signed read) is AWS's own data
 * integrity protocol, and not every S3-compatible API speaks it.
 */
const S3_COMPATIBLE_CHECKSUMS = {
	requestChecksumCalculation: 'WHEN_REQUIRED',
	responseChecksumValidation: 'WHEN_REQUIRED',
} as const satisfies S3ClientConfig

/**
 * Duck-typed on purpose: an `instanceof` would misread a client built by
 * another copy of the SDK as a config and wrap it in a second client.
 */
const isClient = (client: S3Client | S3ClientConfig): client is S3Client =>
	typeof (client as S3Client).send === 'function'

const toClient = (client: S3Client | S3ClientConfig): S3Client =>
	isClient(client)
		? client
		: new S3Client({
				...(client.endpoint ? S3_COMPATIBLE_CHECKSUMS : {}),
				...client,
			})

/** `/` stays a separator; everything else a URL path cannot carry is escaped. */
const encodeKey = (key: string): string =>
	key.split('/').map(encodeURIComponent).join('/')

const toPublicUrl = (
	publicUrl: S3ProviderOptions['publicUrl']
): ((key: string) => string) | undefined => {
	if (typeof publicUrl !== 'string') return publicUrl
	const base = publicUrl.replace(/\/+$/, '')
	return key => `${base}/${encodeKey(key)}`
}

/**
 * S3-compatible provider. One adapter covers AWS S3, Cloudflare R2, Backblaze
 * B2, MinIO and Wasabi — they all speak this protocol; only the client's
 * `endpoint`/`region`/credentials change.
 *
 * It sends only what every one of them accepts: no per-object ACL (B2 and R2
 * have bucket-level visibility only), no server-side encryption header (the
 * bucket's default applies), one `PutObject` per upload rather than a
 * multipart one. The bucket is treated as private (objects readable through
 * signed URLs); `publicUrl` maps the keys a CDN or public domain exposes.
 * Both `@aws-sdk` packages are optional peers — importing this module without
 * them installed fails, but only for the app that chose S3.
 */
export const createS3Provider = ({
	client: clientOrConfig,
	bucket,
	publicUrl: publicUrlOption,
}: S3ProviderOptions): StorageProvider => {
	const client = toClient(clientOrConfig)
	const publicUrl = toPublicUrl(publicUrlOption)

	return {
		name: 's3',
		capabilities: { signedUrl: true, resumable: false, rangeRead: true },

		put: async ({
			key,
			body,
			contentType,
			visibility,
			metadata,
			cacheControl,
		}) => {
			if (visibility === 'public' && !publicUrl) {
				throw new Error(
					's3 provider: a public scope needs the "publicUrl" option — per-object ACLs are blocked on modern buckets, so pass the CDN/public-domain mapping'
				)
			}

			await client.send(
				new PutObjectCommand({
					Bucket: bucket,
					Key: key,
					Body: body,
					ContentType: contentType,
					Metadata: metadata,
					...(cacheControl ? { CacheControl: cacheControl } : {}),
				})
			)

			return {
				key,
				url:
					visibility === 'public'
						? publicUrl!(key)
						: await getSignedUrl(
								client,
								new GetObjectCommand({ Bucket: bucket, Key: key }),
								{ expiresIn: 300 }
							),
			}
		},

		get: async key => {
			const result = await client.send(
				new GetObjectCommand({ Bucket: bucket, Key: key })
			)
			if (!result.Body) throw new Error(`s3 provider: no object at "${key}"`)
			return result.Body.transformToByteArray()
		},

		delete: async key => {
			try {
				await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
				return true
			} catch {
				return false
			}
		},

		signedUrl: (key, { expiresIn, download }) =>
			getSignedUrl(
				client,
				new GetObjectCommand({
					Bucket: bucket,
					Key: key,
					...(download ? { ResponseContentDisposition: 'attachment' } : {}),
				}),
				{ expiresIn }
			),

		// One page holds at most 1000 keys. The sweep deletes what this
		// returns, so a truncated listing would leave the rest behind.
		list: async prefix => {
			const objects: { key: string; size: number }[] = []
			let token: string | undefined
			do {
				const page = await client.send(
					new ListObjectsV2Command({
						Bucket: bucket,
						Prefix: prefix,
						...(token ? { ContinuationToken: token } : {}),
					})
				)
				for (const object of page.Contents ?? []) {
					objects.push({ key: object.Key ?? '', size: object.Size ?? 0 })
				}
				token = page.IsTruncated ? page.NextContinuationToken : undefined
			} while (token)
			return objects
		},
	}
}
