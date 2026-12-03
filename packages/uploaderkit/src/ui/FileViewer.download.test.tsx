// @vitest-environment happy-dom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileViewer, type ViewableFile } from './FileViewer'

// happy-dom serves the page from http://localhost:3000.
const ownPdf: ViewableFile = {
	url: 'blob:http://localhost:3000/application',
	fileName: 'application.pdf',
	mimeType: 'application/pdf',
}
const bucketPdf: ViewableFile = {
	url: 'https://storage.example.com/bucket/invoice.pdf',
	fileName: 'invoice.pdf',
	mimeType: 'application/pdf',
}

const fetchMock = vi.fn()
const anchorClick = vi.fn()
const openMock = vi.fn()

beforeEach(() => {
	fetchMock.mockReset()
	anchorClick.mockReset()
	openMock.mockReset()
	vi.stubGlobal('fetch', fetchMock)
	vi.stubGlobal('open', openMock)
	URL.createObjectURL = vi.fn(() => 'blob:http://localhost:3000/saved')
	URL.revokeObjectURL = vi.fn()
	// Clicking an anchor would navigate happy-dom; record the click instead.
	vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
		this: HTMLAnchorElement
	) {
		anchorClick({ href: this.href, download: this.download })
	})
})
afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

const show = async (file: ViewableFile) => {
	render(<FileViewer file={file} onClose={() => {}} />)
	return screen.findByLabelText('Download')
}

describe('FileViewer download', () => {
	it('leaves a same-origin file to the anchor, which saves it as is', async () => {
		const link = await show(ownPdf)

		const event = new MouseEvent('click', { bubbles: true, cancelable: true })
		link.dispatchEvent(event)

		expect(event.defaultPrevented).toBe(false)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('saves a cross-origin file through a blob instead of opening it', async () => {
		fetchMock.mockResolvedValue(
			new Response(new Blob(['%PDF']), { status: 200 })
		)
		const link = await show(bucketPdf)

		const event = new MouseEvent('click', { bubbles: true, cancelable: true })
		link.dispatchEvent(event)

		expect(event.defaultPrevented).toBe(true)
		await waitFor(() =>
			expect(anchorClick).toHaveBeenCalledWith({
				href: 'blob:http://localhost:3000/saved',
				download: 'invoice.pdf',
			})
		)
		expect(fetchMock).toHaveBeenCalledWith(bucketPdf.url)
		expect(openMock).not.toHaveBeenCalled()
	})

	it('opens the file when the host refuses the fetch (no CORS)', async () => {
		fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
		const link = await show(bucketPdf)

		fireEvent.click(link)

		await waitFor(() =>
			expect(openMock).toHaveBeenCalledWith(
				bucketPdf.url,
				'_blank',
				'noopener,noreferrer'
			)
		)
		expect(anchorClick).not.toHaveBeenCalledWith(
			expect.objectContaining({ href: 'blob:http://localhost:3000/saved' })
		)
	})

	it('opens the file when the host answers with an error', async () => {
		fetchMock.mockResolvedValue(new Response('nope', { status: 403 }))
		const link = await show(bucketPdf)

		fireEvent.click(link)

		await waitFor(() => expect(openMock).toHaveBeenCalledOnce())
	})

	it('goes the same way from the D key', async () => {
		fetchMock.mockResolvedValue(
			new Response(new Blob(['%PDF']), { status: 200 })
		)
		await show(bucketPdf)
		anchorClick.mockReset()
		vi.mocked(HTMLAnchorElement.prototype.click).mockRestore()

		fireEvent.keyDown(window, { key: 'd' })

		await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(bucketPdf.url))
	})
})
