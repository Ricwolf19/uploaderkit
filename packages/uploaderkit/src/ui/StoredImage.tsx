import { useEffect, useRef, useState } from 'react'

import type { StoredFile } from '../types'
import type { ViewableFile } from './FileViewer'

export type StoredImageProps = {
	file: StoredFile
	/** Opens the full-screen viewer — the picture is its own "view" action. */
	onOpen: () => void
	/** The viewer's resolver, so a private picture renders inline too. */
	resolveUrl?: (file: ViewableFile) => Promise<string>
	/** Tooltip of the picture, the row's "view" copy. */
	title: string
}

/**
 * A persisted image drawn inline at 4:3, clicking through to the viewer.
 *
 * Renders nothing once the picture fails — a format the browser cannot draw
 * (HEIC), an expired signature, a resolver that threw — so the row under it
 * stays the whole story instead of a broken-image glyph.
 */
export const StoredImage = ({
	file,
	onOpen,
	resolveUrl,
	title,
}: StoredImageProps) => {
	const [resolved, setResolved] = useState<string | null>(null)
	const [failed, setFailed] = useState(false)

	// In a ref, not the deps: callers pass an inline arrow and resolving is a
	// round trip per picture. Same contract as the viewer.
	const resolveRef = useRef(resolveUrl)
	resolveRef.current = resolveUrl

	useEffect(() => {
		setFailed(false)
		setResolved(null)
		const resolve = resolveRef.current
		if (!resolve) return

		// A `blob:` the resolver minted is ours to free, on every exit path:
		// superseded before it landed, or replaced and unmounted after.
		let alive = true
		let minted: string | null = null
		resolve(file).then(
			url => {
				if (url.startsWith('blob:')) minted = url
				if (alive) setResolved(url)
				else if (minted) URL.revokeObjectURL(minted)
			},
			() => {
				if (alive) setFailed(true)
			}
		)
		return () => {
			alive = false
			if (minted) URL.revokeObjectURL(minted)
		}
		// `file.url` stands in for `file`: a rebuilt `stored` array with the
		// same entry must not resolve again.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [file.url])

	if (failed) return null
	const src = resolveUrl ? resolved : file.url

	return (
		<button
			type='button'
			onClick={onOpen}
			aria-label={file.fileName}
			title={title}
			className='bg-ui-surface-muted focus-visible:ring-ui-ring block aspect-[4/3] w-full cursor-pointer overflow-hidden focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset'
		>
			{src && (
				<img
					src={src}
					alt=''
					loading='lazy'
					decoding='async'
					onError={() => setFailed(true)}
					className='h-full w-full object-cover'
				/>
			)}
		</button>
	)
}
