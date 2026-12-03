/**
 * uploaderkit/server — the server side of the contract.
 *
 * `createStorage` re-validates with the same functions the browser ran and
 * talks to a `StorageProvider`. Framework adapters live in `./server/express`
 * and `./server/next`.
 */

export { createAesGcmCrypto } from './server/crypto'
export {
	createStorage,
	type CreateStorageOptions,
	type KeyInput,
	StorageRequestError,
	type StorageService,
	type UploadInput,
	type UploadResult,
} from './server/storage'
