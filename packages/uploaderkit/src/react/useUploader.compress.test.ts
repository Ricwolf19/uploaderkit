// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { KB } from '../constants'
import { ES_LABELS, type UploaderLabels } from '../labels'
import { defineScopes } from '../scopes'
import type { StoredFile } from '../types'
import { validateSize } from '../validation'
import { compressImage } from './compressImage'
import type { UploadStrategy } from './types'
import { useUploader } from './useUploader'

// Only the encoder is faked: `canCompress` stays real, so the hook decides
// what to defer exactly as it would in a browser.
vi.mock('./compressImage', async importOriginal => ({
	...(await importOriginal<typeof import('./compressImage')>()),
	compressImage: vi.fn(),
}))

const scopes = defineScopes({
	photo: {
		path: (id, file) => `Photos/${id}/${file.name}`,
		visibility: 'public',
		accept: ['png', 'jpg', 'gif', 'webp'],
		maxBytes: 1 * KB,
		category: 'image',
		compress: { maxWidth: 800, format: 'image/webp' },
	},
	docs: {
		path: (id, file) => `Docs/${id}/${file.name}`,
		visibility: 'public',
		accept: ['pdf'],
		maxBytes: 1 * KB,
		category: 'pdf',
	},
})

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const GIF = [0x47, 0x49, 0x46, 0x38]
const PDF = [0x25, 0x50, 0x44, 0x46]
// RIFF....WEBP
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]

const fileOf = (name: string, type: string, header: number[], size: number) => {
	const bytes = new Uint8Array(size)
	bytes.set(header)
	return new File([bytes], name, { type })
}

const tooLarge = (size: number, labels?: Partial<UploaderLabels>) => {
	const result = validateSize(size, 1 * KB, labels)
	if (result.valid) throw new Error('fixture is not over the cap')
	return result.message
}

const storedFor = (file: File): StoredFile => ({
	key: `Photos/b1/${file.name}`,
	url: `memory://${file.name}`,
	scope: 'photo',
	entityId: 'b1',
	fileName: file.name,
	mimeType: file.type,
	size: file.size,
	uploadedAt: 1,
})

const setup = (scope: 'photo' | 'docs') => {
	const onError = vi.fn()
	const strategy = vi.fn<UploadStrategy>(async file => storedFor(file))
	const hook = renderHook(() =>
		useUploader({ scopes, scope, entityId: 'b1', strategy, onError })
	)
	return { ...hook, onError, strategy }
}

beforeEach(() => {
	// `canCompress` asks for it; the stub only has to exist.
	vi.stubGlobal('createImageBitmap', vi.fn())
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.mocked(compressImage).mockReset()
})

describe('useUploader — maxBytes after compression', () => {
	it('accepts a heavy photo the scope will shrink and sends the compressed one', async () => {
		const original = fileOf('storefront.png', 'image/png', PNG, 3 * KB)
		const webp = fileOf('storefront.webp', 'image/webp', WEBP, 400)
		vi.mocked(compressImage).mockResolvedValue(webp)
		const { result, onError, strategy } = setup('photo')

		await act(() => result.current.addFiles([original]))
		expect(result.current.files[0]).toMatchObject({ status: 'idle' })
		expect(onError).not.toHaveBeenCalled()

		await act(() => result.current.upload())

		expect(strategy).toHaveBeenCalledOnce()
		expect(strategy.mock.calls[0]![0]).toBe(webp)
		expect(result.current.files[0]).toMatchObject({ status: 'success' })
	})

	it('fails the item with the validator message when it is still too heavy', async () => {
		const original = fileOf('storefront.png', 'image/png', PNG, 3 * KB)
		// Compression could not help, so the original is what would travel.
		vi.mocked(compressImage).mockResolvedValue(original)
		const { result, onError, strategy } = setup('photo')

		await act(() => result.current.addFiles([original]))
		await act(() => result.current.upload())

		expect(strategy).not.toHaveBeenCalled()
		expect(result.current.files[0]).toMatchObject({
			status: 'error',
			error: tooLarge(3 * KB),
		})
		expect(onError).toHaveBeenCalledWith(tooLarge(3 * KB))
	})

	// Stripping can grow a small photo; the cap is judged on what travels,
	// never on the original it replaced.
	it('judges a stripped copy that outgrew the original', async () => {
		const original = fileOf('home.png', 'image/png', PNG, 900)
		const stripped = fileOf('home.webp', 'image/webp', WEBP, 1_500)
		vi.mocked(compressImage).mockResolvedValue(stripped)
		const { result, strategy } = setup('photo')

		await act(() => result.current.addFiles([original]))
		expect(result.current.files[0]).toMatchObject({ status: 'idle' })
		await act(() => result.current.upload())

		expect(strategy).not.toHaveBeenCalled()
		expect(result.current.files[0]).toMatchObject({
			status: 'error',
			error: tooLarge(1_500),
		})
	})

	it('reads only the capped head of a deferred file at selection', async () => {
		const original = fileOf('storefront.png', 'image/png', PNG, 3 * KB)
		const fullRead = vi.spyOn(original, 'arrayBuffer')
		const { result } = setup('photo')

		await act(() => result.current.addFiles([original]))

		expect(result.current.files[0]).toMatchObject({ status: 'idle' })
		// The core checks size first so an oversized file is never buffered;
		// deferring the size must not buffer it either.
		expect(fullRead).not.toHaveBeenCalled()
	})

	it('defers only the size — lying bytes are still refused at selection', async () => {
		const fake = fileOf('storefront.png', 'image/png', PDF, 3 * KB)
		const { result, onError } = setup('photo')

		await act(() => result.current.addFiles([fake]))

		expect(result.current.files[0]).toMatchObject({ status: 'error' })
		expect(result.current.files[0]!.error).toBe(
			'The file contents do not match its extension'
		)
		expect(onError).toHaveBeenCalledOnce()
	})

	it('keeps the check at selection for what compression cannot touch', async () => {
		const gif = fileOf('loop.gif', 'image/gif', GIF, 3 * KB)
		const photos = setup('photo')
		await act(() => photos.result.current.addFiles([gif]))
		expect(photos.result.current.files[0]).toMatchObject({
			status: 'error',
			error: tooLarge(3 * KB),
		})

		const pdf = fileOf('deed.pdf', 'application/pdf', PDF, 3 * KB)
		const docs = setup('docs')
		await act(() => docs.result.current.addFiles([pdf]))
		expect(docs.result.current.files[0]).toMatchObject({
			status: 'error',
			error: tooLarge(3 * KB),
		})
		expect(compressImage).not.toHaveBeenCalled()
	})

	it('keeps the check at selection where the browser cannot compress', async () => {
		vi.stubGlobal('createImageBitmap', undefined)
		const original = fileOf('storefront.png', 'image/png', PNG, 3 * KB)
		const { result } = setup('photo')

		await act(() => result.current.addFiles([original]))

		expect(result.current.files[0]).toMatchObject({
			status: 'error',
			error: tooLarge(3 * KB),
		})
	})

	it('words the deferred rejection with the copy the hook renders', async () => {
		const original = fileOf('storefront.png', 'image/png', PNG, 3 * KB)
		vi.mocked(compressImage).mockResolvedValue(original)
		const onError = vi.fn()
		const { result } = renderHook(() =>
			useUploader({
				scopes,
				scope: 'photo',
				entityId: 'b1',
				strategy: vi.fn<UploadStrategy>(),
				onError,
				labels: ES_LABELS,
			})
		)

		await act(() => result.current.addFiles([original]))
		await act(() => result.current.upload())

		// The same string the server answers with `createStorage({ labels })`.
		expect(onError).toHaveBeenCalledWith(tooLarge(3 * KB, ES_LABELS))
		expect(onError.mock.calls[0]![0]).toMatch(/^El archivo pesa/)
	})
})
