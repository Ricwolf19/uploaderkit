// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { MB } from '../constants'
import { defineScopes, resolveReplaceMode } from '../scopes'
import { ScopeError } from '../scopes'
import type { StoredFile } from '../types'
import {
	matchSlotByExtension,
	type SlotDefinition,
	slotFileName,
} from './slots'
import type { UploadStrategy } from './types'
import { useSlottedUploader } from './useSlottedUploader'

const scopes = defineScopes({
	identity: {
		// One file per slot: without this the scope sweeps per entity and each
		// upload would delete the other slots.
		maxFiles: 4,
		path: (id, file) => `Companies/${id}/identity/${file.name}`,
		visibility: 'public',
		accept: ['pdf', 'png', 'svg'],
		maxBytes: MB,
	},
	historial: {
		maxFiles: 4,
		path: (id, file) => `Companies/${id}/historial/${file.name}`,
		visibility: 'public',
		accept: ['pdf', 'png', 'svg'],
		maxBytes: MB,
		keepOnRemove: true,
	},
})

const slots: SlotDefinition[] = [
	{ id: 'letterhead', label: 'Hoja membretada', extensions: ['pdf'] },
	{ id: 'logo', label: 'Logo', extensions: ['png', 'svg'] },
]

const PDF_HEADER = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])
const PNG_HEADER = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
])

// The strategy the machine calls — echoes the (already renamed) file back.
const strategy: UploadStrategy = async (file, scope, entityId) => ({
	key: `Companies/${entityId}/identity/${file.name}`,
	url: `memory://${file.name}`,
	scope,
	entityId,
	fileName: file.name,
	mimeType: file.type,
	size: file.size,
	uploadedAt: 1,
})

describe('slot helpers', () => {
	it('renames a file after its slot, keeping the extension', () => {
		expect(slotFileName('letterhead', 'Membrete FINAL v3.pdf')).toBe(
			'letterhead.pdf'
		)
	})

	it('extension matcher prefers an empty slot and falls back to replace', () => {
		const empty = matchSlotByExtension(new Set())
		expect(empty(slots, 'algo.pdf')).toBe('letterhead')
		expect(empty(slots, 'logo.png')).toBe('logo')
		expect(empty(slots, 'video.mp4')).toBeNull()

		const allFilled = matchSlotByExtension(new Set(['letterhead', 'logo']))
		expect(allFilled(slots, 'otro.pdf')).toBe('letterhead')
	})
})

describe('useSlottedUploader', () => {
	it('routes a mixed drop to its slots through the shared machine', async () => {
		const onChange = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				strategy,
				slots,
				value: [],
				onChange,
			})
		)

		expect(result.current.accept).toBe('.pdf,.png,.svg')

		await act(() =>
			result.current.addFiles([
				new File([PDF_HEADER], 'membrete.pdf', { type: 'application/pdf' }),
				new File([PNG_HEADER], 'marca.png', { type: 'image/png' }),
			])
		)

		// One onChange per landed upload; the last call carries both slots.
		const next = onChange.mock.lastCall![0] as {
			slot: string
			stored: StoredFile
		}[]
		expect(next.map(item => item.slot).sort()).toEqual(['letterhead', 'logo'])
		expect(next.find(item => item.slot === 'letterhead')!.stored.fileName).toBe(
			'letterhead.pdf'
		)
	})

	it('rejects a file whose slot does not take its extension', async () => {
		const onError = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				strategy,
				slots,
				value: [],
				onChange: vi.fn(),
				onError,
			})
		)

		await act(() =>
			result.current.addToSlot(
				'letterhead',
				new File([PNG_HEADER], 'foto.png', { type: 'image/png' })
			)
		)

		expect(onError).toHaveBeenCalledWith(
			expect.stringContaining('Hoja membretada')
		)
	})

	it('replacing a filled slot swaps the entry instead of appending', async () => {
		const existing = {
			slot: 'letterhead',
			stored: {
				key: 'Companies/c1/identity/letterhead.pdf',
				url: 'memory://old',
				scope: 'identity',
				entityId: 'c1',
				fileName: 'letterhead.pdf',
				mimeType: 'application/pdf',
				size: 6,
				uploadedAt: 1,
			},
		}
		const onChange = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				strategy,
				slots,
				value: [existing],
				onChange,
			})
		)

		await act(() =>
			result.current.addToSlot(
				'letterhead',
				new File([PDF_HEADER], 'nuevo.pdf', { type: 'application/pdf' })
			)
		)

		const next = onChange.mock.lastCall![0] as (typeof existing)[]
		expect(next).toHaveLength(1)
		expect(next[0]!.stored.url).toBe('memory://letterhead.pdf')
	})

	it('removeSlot empties the slot and reports the rest', () => {
		const value = [
			{
				slot: 'logo',
				stored: {
					key: 'k',
					url: 'u',
					scope: 'identity',
					entityId: 'c1',
					fileName: 'logo.png',
					mimeType: 'image/png',
					size: 1,
					uploadedAt: 1,
				},
			},
		]
		const onChange = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				slots,
				value,
				onChange,
			})
		)

		expect(result.current.slots[1]!.filled).toBeDefined()
		act(() => result.current.removeSlot('logo'))
		expect(onChange).toHaveBeenCalledWith([])
	})

	it('hands the forgotten persisted file to onRemoveStored', () => {
		const stored = {
			key: 'Customers/RFC/identity/logo.png',
			url: 'u',
			scope: 'identity',
			entityId: 'c1',
			fileName: 'logo.png',
			mimeType: 'image/png',
			size: 1,
			uploadedAt: 1,
		}
		const onRemoveStored = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				slots,
				value: [{ slot: 'logo', stored }],
				onChange: vi.fn(),
				onRemoveStored,
			})
		)

		act(() => result.current.removeSlot('logo'))

		// The app deletes the object with THIS key — without the callback it
		// had to diff old-vs-new arrays to even learn which key vanished.
		expect(onRemoveStored).toHaveBeenCalledWith({ slot: 'logo', stored })
	})

	const storedLogo = {
		key: 'Companies/c1/identity/logo.png',
		url: 'u',
		scope: 'identity',
		entityId: 'c1',
		fileName: 'logo.png',
		mimeType: 'image/png',
		size: 1,
		uploadedAt: 1,
	}

	it('deletes through removeStrategy by itself', async () => {
		const removeStrategy = vi.fn().mockResolvedValue(true)
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				slots,
				value: [{ slot: 'logo', stored: storedLogo }],
				onChange: vi.fn(),
				removeStrategy,
			})
		)

		act(() => result.current.removeSlot('logo'))

		expect(removeStrategy).toHaveBeenCalledWith(storedLogo, 'identity', 'c1')
	})

	it('honours the keepOnRemove history contract', () => {
		const removeStrategy = vi.fn().mockResolvedValue(true)
		const onChange = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'historial',
				entityId: 'c1',
				slots,
				value: [
					{
						slot: 'logo',
						stored: { ...storedLogo, key: 'Companies/c1/historial/logo.png' },
					},
				],
				onChange,
				removeStrategy,
			})
		)

		act(() => result.current.removeSlot('logo'))

		// The reference is forgotten, the object survives.
		expect(removeStrategy).not.toHaveBeenCalled()
		expect(onChange).toHaveBeenCalledWith([])
	})

	it('surfaces a refused delete and forgets the reference anyway', async () => {
		const removeStrategy = vi.fn().mockResolvedValue(false)
		const onChange = vi.fn()
		const onError = vi.fn()
		const { result } = renderHook(() =>
			useSlottedUploader({
				scopes,
				scope: 'identity',
				entityId: 'c1',
				slots,
				value: [{ slot: 'logo', stored: storedLogo }],
				onChange,
				onError,
				removeStrategy,
			})
		)

		await act(async () => {
			result.current.removeSlot('logo')
		})

		expect(onChange).toHaveBeenCalledWith([])
		expect(onError).toHaveBeenCalledWith(
			'The file could not be removed from storage'
		)
	})
})

describe('useSlottedUploader — sweeping scopes', () => {
	// The combination that silently deleted a company's letterhead when its
	// logo was uploaded: a scope whose key carries the file name, no maxFiles,
	// and more than one slot pointing at it.
	const sweeping = defineScopes({
		identity: {
			path: (id, file) => `Co/${id}/identity/${file.name}`,
			visibility: 'public',
			accept: ['png', 'svg'],
			maxBytes: MB,
		},
	})

	it('refuses a scope that would sweep its own sibling slots', () => {
		expect(resolveReplaceMode(sweeping.get('identity'))).toBe('entity')
		expect(() =>
			renderHook(() =>
				useSlottedUploader({
					scopes: sweeping,
					scope: 'identity',
					entityId: 'c1',
					value: [],
					onChange: () => {},
					slots: [
						{ id: 'logo', label: 'Logo', extensions: ['png'] },
						{ id: 'isotype', label: 'Isotipo', extensions: ['svg'] },
					],
				})
			)
		).toThrow(ScopeError)
	})

	it('accepts the same scope once it declares its arity', () => {
		const collection = defineScopes({
			identity: {
				maxFiles: 4,
				path: (id, file) => `Co/${id}/identity/${file.name}`,
				visibility: 'public',
				accept: ['png', 'svg'],
				maxBytes: MB,
			},
		})
		expect(resolveReplaceMode(collection.get('identity'))).toBe('key')
		expect(() =>
			renderHook(() =>
				useSlottedUploader({
					scopes: collection,
					scope: 'identity',
					entityId: 'c1',
					value: [],
					onChange: () => {},
					slots: [
						{ id: 'logo', label: 'Logo', extensions: ['png'] },
						{ id: 'isotype', label: 'Isotipo', extensions: ['svg'] },
					],
				})
			)
		).not.toThrow()
	})
})

describe('useSlottedUploader — unique naming', () => {
	it('refuses a scope whose uploads never land on their own key again', () => {
		const unique = defineScopes({
			identity: {
				maxFiles: 4,
				naming: 'unique',
				path: (id, _file, name) => `Co/${id}/identity/${name}`,
				visibility: 'public',
				accept: ['png', 'svg'],
				maxBytes: MB,
			},
		})
		expect(() =>
			renderHook(() =>
				useSlottedUploader({
					scopes: unique,
					scope: 'identity',
					entityId: 'c1',
					value: [],
					onChange: () => {},
					slots: [{ id: 'logo', label: 'Logo', extensions: ['png'] }],
				})
			)
		).toThrow(/naming 'original'/)
	})
})
