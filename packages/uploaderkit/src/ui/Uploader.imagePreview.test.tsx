// @vitest-environment happy-dom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MB } from '../constants'
import { defineScopes } from '../scopes'
import type { StoredFile } from '../types'
import { Uploader } from './Uploader'

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

const scopes = defineScopes({
	photos: {
		maxFiles: 4,
		path: (id, file) => `Photos/${id}/${file.name}`,
		visibility: 'public',
		accept: ['png', 'webp', 'pdf'],
		maxBytes: MB,
	},
})

const stored = (fileName: string, mimeType: string): StoredFile => ({
	key: `Photos/b1/${fileName}`,
	url: `https://cdn/Photos/b1/${fileName}?v=abc`,
	scope: 'photos',
	entityId: 'b1',
	fileName,
	mimeType,
	size: 2048,
	uploadedAt: 1,
})

const photo = stored('storefront.webp', 'image/webp')
const deed = stored('deed.pdf', 'application/pdf')

const renderUploader = (
	props: Partial<Parameters<typeof Uploader<typeof scopes.scopes>>[0]> = {}
) =>
	render(
		<Uploader
			scopes={scopes}
			scope='photos'
			entityId='b1'
			stored={[photo, deed]}
			imagePreview
			{...props}
		/>
	)

/** Pictures drawn in the list — the viewer portals its own `<img>`. */
const inlinePictures = () =>
	Array.from(document.querySelectorAll('button > img')) as HTMLImageElement[]

describe('Uploader imagePreview', () => {
	it('draws a stored image inline, lazily, and leaves other files as rows', () => {
		renderUploader()

		const [picture, ...rest] = inlinePictures()
		expect(rest).toHaveLength(0)
		expect(picture!.getAttribute('src')).toBe(photo.url)
		expect(picture!.getAttribute('loading')).toBe('lazy')
		expect(picture!.getAttribute('decoding')).toBe('async')
		// Both rows keep their name, size and actions.
		expect(screen.getByText('storefront.webp')).toBeTruthy()
		expect(screen.getByText('deed.pdf')).toBeTruthy()
		expect(screen.getAllByText('2.0 KB')).toHaveLength(2)
		expect(screen.getAllByText('View')).toHaveLength(2)
	})

	it('is off by default', () => {
		renderUploader({ imagePreview: undefined })
		expect(inlinePictures()).toHaveLength(0)
	})

	it('tells an image by its extension when the MIME type is missing', () => {
		renderUploader({ stored: [{ ...photo, mimeType: '' }] })
		expect(inlinePictures()).toHaveLength(1)
	})

	it('opens the viewer from the picture itself', async () => {
		renderUploader()

		fireEvent.click(screen.getByLabelText('storefront.webp'))

		await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
		expect(
			screen.getByRole('dialog').querySelector('img')?.getAttribute('src')
		).toBe(photo.url)
	})

	it('keeps confirmRemove in front of the removal', async () => {
		const onRemoveStored = vi.fn()
		renderUploader({ confirmRemove: true, onRemoveStored })

		fireEvent.click(screen.getAllByText('Remove')[0]!)
		expect(onRemoveStored).not.toHaveBeenCalled()

		await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
		fireEvent.click(screen.getByText('Confirm'))
		expect(onRemoveStored).toHaveBeenCalledWith(photo)
	})

	// HEIC on Chrome, an expired url: a broken-image glyph says nothing the
	// row does not already say better.
	it('falls back to the plain row when the picture fails to load', async () => {
		renderUploader()

		fireEvent.error(inlinePictures()[0]!)

		await waitFor(() => expect(inlinePictures()).toHaveLength(0))
		expect(screen.getByText('storefront.webp')).toBeTruthy()
	})

	it('renders through resolveViewUrl and frees the blob it minted', async () => {
		const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
		const resolveViewUrl = vi.fn(async () => 'blob:http://localhost:3000/p1')
		const { unmount } = renderUploader({ resolveViewUrl })

		await waitFor(() =>
			expect(inlinePictures()[0]?.getAttribute('src')).toBe(
				'blob:http://localhost:3000/p1'
			)
		)
		expect(resolveViewUrl).toHaveBeenCalledWith(photo)

		unmount()
		expect(revoke).toHaveBeenCalledWith('blob:http://localhost:3000/p1')
	})
})
