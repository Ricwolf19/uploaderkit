import { useMemo, useState } from 'react'
import { formatFileSize, type StoredFile } from 'uploaderkit'
import { Uploader } from 'uploaderkit/ui'

import { createFakeBucket } from '../fakeBucket'
import { createFakeStrategy } from '../fakeStrategy'
import { demoScopes } from '../scopes'
import { DemoCard, DemoSplit, Hint, ResultPanel } from '../shell/ui'

/**
 * A form's photo field: the scope converts to WebP, judges `maxBytes` on what
 * travels and stores each upload under a fresh id, and `imagePreview` keeps
 * the saved picture on screen — View and Remove (behind its confirmation)
 * stay on the row under it.
 */
export const PhotoExample = () => {
	const strategy = useMemo(
		() =>
			createFakeStrategy({
				duration: 900,
				bucket: { store: createFakeBucket(), scopes: demoScopes as never },
			}),
		[]
	)
	const [saved, setSaved] = useState<StoredFile[]>([])
	const [original, setOriginal] = useState<number | null>(null)

	return (
		<DemoSplit
			main={
				<>
					<DemoCard title='Foto de la sucursal'>
						<Uploader
							scopes={demoScopes}
							scope='demo-photo'
							entityId='photo'
							strategy={strategy}
							imagePreview
							confirmRemove
							stored={saved}
							description='PNG, JPG o WebP — se guarda como WebP de hasta 1 MB'
							onUploadStart={files => setOriginal(files[0]?.file.size ?? null)}
							onUploaded={setSaved}
							onRemoveStored={() => setSaved([])}
						/>
						{saved[0] && original !== null && (
							<p className='text-xs text-slate-500'>
								Original {formatFileSize(original)} → enviado{' '}
								{formatFileSize(saved[0].size)} como{' '}
								<code>{saved[0].fileName}</code>
							</p>
						)}
					</DemoCard>
					<Hint>
						Suelta una foto de cámara de más de 1 MB: pasa, porque el tope se
						mide después de comprimir. El navegador que no sabe escribir WebP la
						deja en su formato original, nunca con bytes mal etiquetados. Cada
						subida cae en una key nueva (<code>naming: &apos;unique&apos;</code>
						), así que el <code>cacheControl</code> inmutable del scope nunca
						sirve una foto vieja.
					</Hint>
				</>
			}
			aside={
				saved[0] ? (
					<ResultPanel label='StoredFile' data={saved[0]} />
				) : undefined
			}
		/>
	)
}
