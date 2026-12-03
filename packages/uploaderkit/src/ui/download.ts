/**
 * Whether this page shares an origin with `url`. A `blob:` carries the origin
 * that minted it; a `data:` URL gets an opaque one, so it never matches.
 */
export const isSameOrigin = (url: string): boolean => {
	try {
		return new URL(url, window.location.href).origin === window.location.origin
	} catch {
		return false
	}
}

/**
 * Whether an anchor's `download` attribute works for `url`. Browsers honour
 * it only for same-origin, `blob:` and `data:` URLs; for anything else they
 * ignore it and open the file instead, so a PDF lands in a tab.
 */
export const savesDirectly = (url: string): boolean =>
	/^(blob|data):/i.test(url) || isSameOrigin(url)

/** Long enough for the browser to start the save; a revoked URL aborts it. */
const REVOKE_AFTER_MS = 10_000

const saveBlob = (blob: Blob, fileName?: string) => {
	const objectUrl = URL.createObjectURL(blob)
	const anchor = document.createElement('a')
	anchor.href = objectUrl
	anchor.download = fileName ?? ''
	anchor.rel = 'noopener'
	anchor.style.display = 'none'
	document.body.append(anchor)
	anchor.click()
	anchor.remove()
	setTimeout(() => URL.revokeObjectURL(objectUrl), REVOKE_AFTER_MS)
}

/**
 * Saves a cross-origin file by fetching it into a `blob:`, which the browser
 * does save under `fileName`. The host must allow this origin (CORS); when the
 * fetch is refused, the file opens in a new tab, as the plain link would have.
 * Resolves `true` when it was saved.
 */
export const downloadCrossOrigin = async (
	url: string,
	fileName?: string
): Promise<boolean> => {
	try {
		const response = await fetch(url)
		if (!response.ok) throw new Error(`HTTP ${response.status}`)
		saveBlob(await response.blob(), fileName)
		return true
	} catch {
		window.open(url, '_blank', 'noopener,noreferrer')
		return false
	}
}
