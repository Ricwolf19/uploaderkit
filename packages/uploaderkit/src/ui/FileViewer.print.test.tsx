// @vitest-environment happy-dom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	FileViewer,
	type FileViewerProps,
	type ViewableFile,
} from './FileViewer'

const withPdfViewer = (enabled: boolean | undefined) =>
	Object.defineProperty(navigator, 'pdfViewerEnabled', {
		value: enabled,
		configurable: true,
	})

beforeEach(() => withPdfViewer(true))
afterEach(() => {
	cleanup()
	withPdfViewer(undefined)
})

// happy-dom serves the page from http://localhost:3000.
const ownPdf: ViewableFile = {
	url: 'blob:http://localhost:3000/application',
	fileName: 'application.pdf',
	mimeType: 'application/pdf',
}

/** Renders the viewer, lets the frame "load" and stubs its `print`. */
const open = async (
	file: ViewableFile,
	props: Partial<FileViewerProps> = {}
) => {
	render(<FileViewer file={file} onClose={() => {}} {...props} />)
	await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy())
	const frame = document.querySelector('iframe')!
	const print = vi.fn()
	Object.defineProperty(frame.contentWindow!, 'print', {
		value: print,
		configurable: true,
	})
	fireEvent.load(frame)
	return { frame, print }
}

describe('FileViewer print', () => {
	it('prints a same-origin pdf from its own frame', async () => {
		const { print } = await open(ownPdf)

		fireEvent.click(await screen.findByLabelText('Print'))

		expect(print).toHaveBeenCalledOnce()
	})

	it('waits for the frame to load — earlier prints a blank page', async () => {
		render(<FileViewer file={ownPdf} onClose={() => {}} />)
		await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy())

		expect(screen.queryByLabelText('Print')).toBeNull()
	})

	it('waits again when the same pdf is reopened in a fresh frame', async () => {
		const { rerender } = render(<FileViewer file={ownPdf} onClose={() => {}} />)
		await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy())
		fireEvent.load(document.querySelector('iframe')!)
		await screen.findByLabelText('Print')

		rerender(<FileViewer file={null} onClose={() => {}} />)
		await waitFor(() => expect(document.querySelector('iframe')).toBeNull())
		rerender(<FileViewer file={ownPdf} onClose={() => {}} />)
		await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy())

		expect(screen.queryByLabelText('Print')).toBeNull()
	})

	it('P prints and is hinted, but never with a modifier held', async () => {
		const { print } = await open(ownPdf)
		await screen.findByLabelText('Print')
		expect(screen.getByText('P')).toBeTruthy()

		// ⌘P belongs to the browser.
		fireEvent.keyDown(window, { key: 'p', metaKey: true })
		expect(print).not.toHaveBeenCalled()

		fireEvent.keyDown(window, { key: 'P' })
		expect(print).toHaveBeenCalledOnce()
	})

	// A foreign document throws on `print()`, and fetching it into a blob
	// would need the bucket's CORS — the resolver is the way in.
	it('is not offered for a foreign origin', async () => {
		await open({ ...ownPdf, url: 'https://storage.example/application.pdf' })

		expect(screen.queryByLabelText('Print')).toBeNull()
		expect(screen.queryByText('P')).toBeNull()
	})

	it('is not offered where the pdf falls back to the download card', async () => {
		withPdfViewer(false)
		render(<FileViewer file={ownPdf} onClose={() => {}} />)

		await waitFor(() =>
			expect(screen.getByText('This format has no preview')).toBeTruthy()
		)
		expect(screen.queryByLabelText('Print')).toBeNull()
	})

	it('is not offered for an image, nor when the screen opts out', async () => {
		render(
			<FileViewer
				file={{ ...ownPdf, mimeType: 'image/png', fileName: 'a.png' }}
				onClose={() => {}}
			/>
		)
		await waitFor(() => expect(document.querySelector('img')).toBeTruthy())
		expect(screen.queryByLabelText('Print')).toBeNull()
		cleanup()

		await open(ownPdf, { printable: false })
		expect(screen.queryByLabelText('Print')).toBeNull()
	})

	it('falls back to the tab when the frame refuses to be scripted', async () => {
		const { frame } = await open(ownPdf)
		Object.defineProperty(frame.contentWindow!, 'print', {
			value: () => {
				throw new DOMException('Blocked a frame', 'SecurityError')
			},
			configurable: true,
		})
		const openTab = screen.getByLabelText('Open in tab')
		const clicked = vi.fn((event: Event) => event.preventDefault())
		openTab.addEventListener('click', clicked)

		fireEvent.click(await screen.findByLabelText('Print'))

		expect(clicked).toHaveBeenCalledOnce()
	})

	it('speaks Spanish through the labels', async () => {
		await open(ownPdf, { labels: { print: 'Imprimir' } })
		expect(await screen.findByLabelText('Imprimir')).toBeTruthy()
	})
})
