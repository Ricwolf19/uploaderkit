import { COMPRESS_FORMAT_EXTENSIONS, FILE_CATEGORY_CONFIG } from './constants'
import { nameUpload, toAcceptAttribute } from './file'
import type { UploaderLabels } from './labels'
import type {
	FileLike,
	FileNaming,
	ReplaceMode,
	ScopeConfig,
	ScopeRegistry,
	StorageProvider,
	ValidationResult,
} from './types'
import { validateFile } from './validation'

/** Thrown for a definition or wiring mistake — never for a user's bad file. */
export class ScopeError extends Error {
	override name = 'ScopeError'
}

/** Stand-in entity used to compare the SHAPE of two `path` callbacks. */
const PROBE_ENTITY = '__entity__'

const probeFile = (name: string): FileLike => ({
	name,
	size: 0,
	type: '',
	arrayBuffer: async () => new ArrayBuffer(0),
})

/** The key `path` builds for a file whose segment is `name` already. */
const probeKey = (scope: ScopeConfig, entityId: string, name: string) =>
	scope.path(entityId, probeFile(name), name)

/** True when `path` returns the same key whatever the file is called. */
export const hasStableKey = (scope: ScopeConfig): boolean =>
	probeKey(scope, PROBE_ENTITY, 'a.png') ===
	probeKey(scope, PROBE_ENTITY, 'b.png')

/**
 * True when the key follows the segment the kit hands `path`, not only
 * `file.name` — the one place a unique policy's id can reach the key.
 */
const readsName = (scope: ScopeConfig): boolean =>
	scope.path(PROBE_ENTITY, probeFile('a.png'), 'a.png') !==
	scope.path(PROBE_ENTITY, probeFile('a.png'), 'b.png')

const FILE_NAMINGS: readonly FileNaming[] = [
	'original',
	'unique',
	'readable-unique',
]

/** `public` as a directive, not as a substring of another one. */
const PUBLIC_DIRECTIVE = /(^|,)\s*public\s*(,|$)/i

/**
 * The mode a scope runs in when it does not name one.
 *
 * @see AGENTS.md §3 — why a stable key needs no sweep and a name-carrying one does
 */
export const resolveReplaceMode = (scope: ScopeConfig): ReplaceMode => {
	if (scope.replace !== undefined) return scope.replace
	if ((scope.maxFiles ?? 1) > 1) return 'key'
	return hasStableKey(scope) ? 'key' : 'entity'
}

const dirname = (key: string) => {
	const cut = key.lastIndexOf('/')
	return cut === -1 ? '' : key.slice(0, cut)
}

/** Folder an `'entity'` replace is allowed to sweep. */
export const resolveScopePrefix = (
	scope: ScopeConfig,
	entityId: string
): string =>
	scope.prefix?.(entityId) ?? dirname(probeKey(scope, entityId, 'probe.bin'))

/**
 * The scope's folder for an entity, without a trailing slash: the unit the
 * sweep lists and ownership is judged against, always by whole segments.
 */
export const resolveScopeFolder = (
	scope: ScopeConfig,
	entityId: string
): string => resolveScopePrefix(scope, entityId).replace(/\/+$/, '')

/** `a` contains `b`, counting only whole path segments. */
const containsPath = (a: string, b: string) => b === a || b.startsWith(`${a}/`)

const assertDefinition = (name: string, scope: ScopeConfig): void => {
	if (typeof scope.path !== 'function') {
		throw new ScopeError(`Scope "${name}": "path" must be a function`)
	}
	if (!Number.isFinite(scope.maxBytes) || scope.maxBytes <= 0) {
		throw new ScopeError(
			`Scope "${name}": "maxBytes" must be a positive number`
		)
	}
	if (scope.accept.length === 0) {
		throw new ScopeError(
			`Scope "${name}": "accept" cannot be empty — list the extensions this scope takes`
		)
	}

	// A scope narrows its category, never widens it. Otherwise a 'pdf' scope
	// could quietly start taking executables.
	if (scope.category && scope.category !== 'any') {
		const allowed = FILE_CATEGORY_CONFIG[scope.category].extensions
		const outside = scope.accept.filter(
			extension => !allowed.includes(extension)
		)
		if (outside.length > 0) {
			throw new ScopeError(
				`Scope "${name}": ${outside.join(', ')} not allowed by category "${scope.category}"`
			)
		}
	}

	if (scope.compress) {
		const imageOnly = FILE_CATEGORY_CONFIG.image.extensions
		const notImages = scope.accept.filter(
			extension => !imageOnly.includes(extension)
		)
		if (notImages.length > 0) {
			throw new ScopeError(
				`Scope "${name}": "compress" only applies to images, but it accepts ${notImages.join(', ')}`
			)
		}
	}

	const format = scope.compress?.format
	if (format !== undefined) {
		const extension = COMPRESS_FORMAT_EXTENSIONS[format]
		if (!extension) {
			throw new ScopeError(
				`Scope "${name}": compress.format must be one of ${Object.keys(COMPRESS_FORMAT_EXTENSIONS).join(', ')}, received ${String(format)}`
			)
		}
		// Both sides validate by name: without the extension in `accept`, the
		// server would refuse every file the conversion produced.
		if (!scope.accept.includes(extension)) {
			throw new ScopeError(
				`Scope "${name}": compress.format "${format}" renames uploads to .${extension}, but "accept" lists only ${scope.accept.join(', ')} — ` +
					`every converted file would be rejected. Add '${extension}' to accept.`
			)
		}
	}

	if (scope.naming !== undefined) {
		if (!FILE_NAMINGS.includes(scope.naming)) {
			throw new ScopeError(
				`Scope "${name}": "naming" must be one of ${FILE_NAMINGS.join(', ')}, received ${String(scope.naming)}`
			)
		}
		// The id travels only in the segment handed to `path`: a key built
		// from `file.name` drops it, and every upload lands on the same key —
		// the overwrite the policy exists to prevent.
		if (scope.naming !== 'original' && !readsName(scope)) {
			throw new ScopeError(
				`Scope "${name}" declares naming "${scope.naming}" but its path ignores the name it is handed, ` +
					'so the id would be dropped and uploads would overwrite each other. ' +
					"End the key with path's third argument: (id, file, name) => `Docs/{id}/{name}`."
			)
		}
	}

	// A signed url is a promise that access expires; a shared cache told to
	// keep the response would serve it past the signature.
	if (
		scope.visibility === 'private' &&
		scope.cacheControl !== undefined &&
		PUBLIC_DIRECTIVE.test(scope.cacheControl)
	) {
		throw new ScopeError(
			`Scope "${name}" is private but its cacheControl "${scope.cacheControl}" lets shared caches keep what a signed url served. ` +
				"Use 'private, …' or drop cacheControl."
		)
	}

	if (scope.maxFiles !== undefined) {
		if (!Number.isInteger(scope.maxFiles) || scope.maxFiles < 1) {
			throw new ScopeError(
				`Scope "${name}": "maxFiles" must be a positive integer, received ${String(scope.maxFiles)}`
			)
		}
	}

	// The contradiction the derived default exists to prevent: a scope that
	// holds a collection cannot also erase the collection on every upload.
	if (scope.replace === 'entity' && (scope.maxFiles ?? 1) > 1) {
		throw new ScopeError(
			`Scope "${name}": replace "entity" contradicts maxFiles ${scope.maxFiles} — ` +
				'an entity-wide replace would delete the other files on the next upload. ' +
				"Use 'key' to overwrite one slot, or false to keep every version."
		)
	}

	if (
		resolveReplaceMode(scope) === 'entity' &&
		resolveScopePrefix(scope, PROBE_ENTITY) === ''
	) {
		throw new ScopeError(
			`Scope "${name}": replace "entity" needs a folder to sweep, but "path" resolves to a ` +
				'bucket-root key. Nest the key under a folder, or declare "prefix".'
		)
	}
}

/**
 * Rejects a registry where sweeping one scope would reach another's objects.
 *
 * `path` shapes are compared through a placeholder entity, so this catches the
 * real hazard — two scopes sharing a folder for the SAME entity — while two
 * scopes rooted at different entity folders stay independent. A false positive
 * is answered with an explicit `prefix`, and the message says so.
 */
const assertNoSweepCollision = (scopes: Record<string, ScopeConfig>): void => {
	const entries = Object.entries(scopes)

	for (const [name, scope] of entries) {
		if (resolveReplaceMode(scope) !== 'entity') continue
		const prefix = resolveScopePrefix(scope, PROBE_ENTITY)

		for (const [otherName, other] of entries) {
			if (otherName === name) continue
			const otherKey = probeKey(other, PROBE_ENTITY, 'probe.bin')
			if (!containsPath(prefix, otherKey)) continue

			throw new ScopeError(
				`Scope "${name}" replaces per entity and would sweep "${prefix}", which also holds ` +
					`scope "${otherName}" — an upload to one would delete the other's files. ` +
					'Give each its own folder, or declare a narrower "prefix".'
			)
		}
	}
}

/**
 * Declares every destination an app can write to. The returned registry is
 * imported by the client (to configure inputs and pre-validate) and by the
 * server (to authorize and re-validate), which is what keeps the two in sync.
 *
 * Definitions are checked eagerly: a malformed scope throws at import time,
 * not on the first upload. That includes the two replace mistakes no runtime
 * check could recover from — an entity-wide replace on a collection, and two
 * scopes whose folders overlap, where an avatar upload would delete the same
 * user's documents — plus a unique `naming` whose path drops the id, a
 * `compress.format` outside `accept`, and a private scope whose
 * `cacheControl` lets shared caches keep it.
 */
export const defineScopes = <T extends Record<string, ScopeConfig>>(
	scopes: T
): ScopeRegistry<T> => {
	for (const [name, scope] of Object.entries(scopes)) {
		assertDefinition(name, scope)
	}
	assertNoSweepCollision(scopes)

	const names = Object.keys(scopes) as (keyof T & string)[]

	const get = (name: string): ScopeConfig => {
		const scope = scopes[name as keyof T]
		if (!scope) {
			throw new ScopeError(
				`Unknown scope "${name}". Declared: ${names.join(', ')}`
			)
		}
		return scope
	}

	return {
		scopes,
		names,
		get,
		has: name => name in scopes,
		accept: name => toAcceptAttribute(get(name).accept),
	}
}

/**
 * The one validation call. Client runs it for feedback, server runs it for
 * safety, both against the same scope.
 *
 * `labels` is what keeps the two answers identical in wording as well as in
 * verdict: the hook passes the copy it renders with, `createStorage` passes
 * the copy it was configured with.
 */
export const validateForScope = async <T extends Record<string, ScopeConfig>>(
	registry: ScopeRegistry<T>,
	name: string,
	file: FileLike,
	labels?: Partial<UploaderLabels>
): Promise<ValidationResult> => {
	const scope = registry.get(name)
	const category = scope.category
		? FILE_CATEGORY_CONFIG[scope.category]
		: undefined

	return validateFile(file, {
		maxBytes: scope.maxBytes,
		allowedExtensions: scope.accept,
		validateMagicNumbers: category?.validateMagicNumbers ?? true,
		labels,
	})
}

/**
 * Fails fast when a provider cannot honour what the scopes promise — a private
 * scope on a provider that cannot sign URLs is a runtime 403 waiting to happen.
 */
export const assertProviderSupports = <T extends Record<string, ScopeConfig>>(
	registry: ScopeRegistry<T>,
	provider: StorageProvider
): void => {
	const needsSigning = registry.names.filter(
		name => registry.get(name).visibility === 'private'
	)

	if (needsSigning.length > 0 && !provider.capabilities.signedUrl) {
		throw new ScopeError(
			`Provider "${provider.name}" cannot sign URLs, but these scopes are private: ${needsSigning.join(', ')}`
		)
	}
}

/**
 * Whether a key would escape its own prefix.
 *
 * Judged per SEGMENT. A `key.includes('..')` test reads as the same check and
 * is not: `report..pdf` and `Screenshot at 4.18.54 p.m..png` carry two dots
 * without ever being traversal, and a macOS screenshot is the common case, not
 * a corner one. Traversal needs a segment that IS `..`, so that is what this
 * asks.
 */
const escapesPrefix = (key: string): boolean =>
	key.startsWith('/') ||
	key.split('/').some(segment => segment === '..' || segment === '.')

/**
 * Resolves the storage key for an upload: the scope's `naming` builds the
 * file's segment and `path` places it.
 *
 * A unique policy mints a new id on every call — call it once per upload, or
 * pass `id` to reproduce a key. The traversal guard is a backstop, not a
 * sanitizer: it refuses a key rather than rewriting one, because a client
 * computing the same key to decide replace mode would then disagree with the
 * server. The segment `path` receives is already sanitized, so a path that
 * ends in it never has anything to refuse.
 */
export const resolveKey = <T extends Record<string, ScopeConfig>>(
	registry: ScopeRegistry<T>,
	name: string,
	entityId: string,
	file: FileLike,
	id?: string
): string => {
	const scope = registry.get(name)
	const key = scope.path(
		entityId,
		file,
		nameUpload(file.name, scope.naming, id)
	)
	if (escapesPrefix(key)) {
		throw new ScopeError(`Scope "${name}" produced an unsafe key: ${key}`)
	}
	return key
}

/** Undoes percent-encoding until it stops changing — a double-encoded `..` included. */
const decodeFully = (segment: string): string => {
	let current = segment
	for (let pass = 0; pass < 3; pass++) {
		let next: string
		try {
			next = decodeURIComponent(current)
		} catch {
			return current
		}
		if (next === current) return current
		current = next
	}
	return current
}

/**
 * A segment that names one thing, read as is or decoded: never empty, never
 * `.` or `..`, never carrying a separator. A key is fine raw and still
 * dangerous to anything downstream that decodes it.
 */
const isPlainSegment = (segment: string): boolean =>
	segment !== '' &&
	[segment, decodeFully(segment)].every(
		form =>
			form !== '.' &&
			form !== '..' &&
			!form.includes('/') &&
			!form.includes('\\')
	)

/**
 * Whether `key` belongs to scope `name` for `entityId` — the check every key a
 * client sends must pass before the provider sees it.
 *
 * The key must be plain (see {@link isPlainSegment}) and sit inside the scope's
 * folder for that entity, by whole segments: `Users/u1` never reaches
 * `Users/u10/…`. A scope with a stable key also owns that exact key. When
 * another scope claims the key more specifically — a deeper folder, or its
 * exact stable key — it is that scope's, so a request on the avatar scope
 * cannot reach the same user's documents, nor bypass their `keepOnRemove`.
 *
 * A scope whose path ignores `entityId` shares its folder across entities;
 * one whose keys sit at the bucket root has no folder and owns no client key.
 */
export const ownsKey = <T extends Record<string, ScopeConfig>>(
	registry: ScopeRegistry<T>,
	name: string,
	entityId: string,
	key: string
): boolean => {
	if (!isPlainSegment(entityId)) return false
	if (!key.split('/').every(isPlainSegment)) return false

	// How specifically a scope claims the key: 0 when it does not.
	const claim = (scope: ScopeConfig): number => {
		if (hasStableKey(scope) && probeKey(scope, entityId, 'probe.bin') === key) {
			return Number.POSITIVE_INFINITY
		}
		const folder = resolveScopeFolder(scope, entityId)
		return folder !== '' && key.startsWith(`${folder}/`)
			? folder.split('/').length
			: 0
	}

	const own = claim(registry.get(name))
	return (
		own > 0 &&
		registry.names.every(
			other => other === name || claim(registry.get(other)) <= own
		)
	)
}
