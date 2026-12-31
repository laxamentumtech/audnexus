// Transactional writer for the book history feature. Every history-enabled
// current/state/revision/asset change uses one MongoClient session with
// `session.withTransaction` (snapshot read concern, majority write concern,
// primary reads) and ends the session in `finally`. No upstream requests,
// Redis operations, or logging side effects run inside a retryable callback;
// session operations await serially. Reads are recomputed on every callback
// retry, before-values included — upserts are keyed and idempotent.
//
// Trust levels: current-book identity requires exactly one exact-region row
// and no region-less/unsupported competing candidate. Ambiguity blocks
// refresh persistence and delete with a conflict; an established history
// state is still independently readable by the read-only routes.

import type { ClientSession, DeleteResult, Document, MongoClient } from 'mongodb'
import { ObjectId } from 'mongodb'
import { createHash, randomUUID } from 'node:crypto'

import type {
	BookObservation,
	FieldBaseline,
	HistoryBaselines,
	RenditionBaseline
} from '#config/bookHistory'
import {
	bookKey,
	HistoryValueSchema,
	isSupportedRegionValue,
	SEED_PROGRESS_ID,
	SUPPORTED_REGIONS
} from '#config/bookHistory'
import { DATABASE_INDEXES } from '#config/databaseIndexes'
import type { ApiBook, ApiRatings } from '#config/types'
import { ApiBookSchema, asin10Regex, AsinSchema } from '#config/types'
import { parseArtworkReference } from '#helpers/books/audible/BookObservation'
import type { ComparisonResult } from '#helpers/books/BookHistoryComparison'
import { compareBookObservation } from '#helpers/books/BookHistoryComparison'
import {
	type BookDefaultedField,
	buildEffectiveWrite,
	isValidStoredGenres
} from '#helpers/database/bookWriteProjection'
import {
	assertRequiredIndexes,
	IndexRequirementError,
	inspectIndexes
} from '#helpers/database/indexes'
import { ConflictError } from '#helpers/errors/ApiErrors'

const COLLECTIONS = {
	state: 'book_history_states',
	revision: 'book_history_revisions',
	artwork: 'book_artwork',
	seedProgress: 'book_history_seed_progress',
	identityException: 'book_history_identity_exceptions',
	books: 'books'
} as const

/** Hard cap on the per-key generation counter (a JS safe integer). */
const GENERATION_LIMIT = Number.MAX_SAFE_INTEGER

export type PersistDisposition = 'accepted' | 'rejected' | 'stale' | 'transient'

export interface PersistInput {
	asin: string
	region: string
	generation: number
	book: ApiBook
	defaultedFields?: readonly BookDefaultedField[]
	observation: BookObservation
}

export interface PersistResult {
	data: ApiBook | null
	modified: boolean
	disposition: PersistDisposition
}

/**
 * The ratings repair's outcome, mirroring `PersistResult`'s disposition
 * style: a lost fence is a distinct RESULT, not an error. `superseded`
 * means a newer generation owns the fence — the conditional update matched
 * 0 and the books write was not attempted. It is a race, not a failure;
 * genuine database errors still throw.
 */
export interface RatingsRepairResult {
	/** The books write's `modifiedCount` (0 when a concurrent writer
	 * already handled the row — rated it, superseded the generation, or
	 * deleted the book). */
	modified: number
	/** True when a newer generation owns the fence; the books write was
	 * not attempted and nothing was written. */
	superseded: boolean
}

/** Raw document shapes as stored (not papr-stamped). The papr model's
 * document type (the Zod-decoded `BookHistoryStateDocument` /
 * `BookHistorySeedProgressDocument` in `#config/models/BookHistory`) is
 * AUTHORITATIVE: these interfaces mirror it for the store's raw read/write
 * boundary, and must be kept in sync when the papr schema changes. A full
 * compile-time link is not expressible (papr's document type carries
 * papr-internal stamped fields that are not part of the raw shape). */
interface SeedProgressDoc extends Document {
	_id: string
	runId: string
	completed: boolean
	startedAt: Date
	updatedAt: Date
	lastId?: ObjectId | null
	upperId?: ObjectId | null
}

interface StateDoc extends Document {
	_id: string
	asin: string
	region: string
	allocatedGeneration: number
	acceptedGeneration: number
	deleteFence: number
	revision: number
	assetSequence: number
	stateVersion: number
	established: boolean
	legacyCaptured: boolean
	startedAt?: Date | null
	fields?: FieldBaseline[]
	renditions?: RenditionBaseline[]
}

interface CurrentResolution {
	trustedBook: Document | null
	exactCount: number
	competitorCount: number
}

/** Sanitize an existing document into the validated public projection. */
function toApiBook(doc: Document | null | undefined): ApiBook | null {
	if (!doc) return null
	const parsed = ApiBookSchema.safeParse(doc)
	return parsed.success ? parsed.data : null
}

/**
 * Fallback stored source for a row that fails the public parse: the raw
 * document with its internal keys stripped. Preserves every stored value
 * (including series keys) so the effective write retains it.
 */
function stripDocMeta(doc: Document): ApiBook {
	const rest: Record<string, unknown> = { ...doc }
	delete rest._id
	delete rest.createdAt
	delete rest.updatedAt
	return rest as unknown as ApiBook
}

/** Pre-order: a freshly fetched releaseDate strictly in the future. */
function isPreOrderBook(book: ApiBook): boolean {
	return book.releaseDate > new Date()
}

/**
 * The existing update flow's genre safeguard, reproduced exactly
 * (`PaprAudibleBookHelper.createOrUpdate`): an unequal update is only
 * allowed when genre evidence exists — the stored genres are non-empty,
 * or the stored genres are absent and the incoming genres are non-empty —
 * (no "nuked data" updates).
 */
function genreSafeguardPasses(oldDoc: Document, newBook: ApiBook): boolean {
	// An empty array is NO genre evidence: `Boolean([])` is true, and
	// counting a stored `genres: []` as evidence would freeze genre-less
	// legacy rows forever.
	const oldHasGenres = isValidStoredGenres(oldDoc.genres) && oldDoc.genres.length > 0
	const newHasGenres = Boolean(newBook.genres?.length)
	// Neither side carries genre evidence: there is nothing to protect from
	// being nuked. Rejecting here permanently froze legacy rows that never
	// had category ladders — every other field, including ratings, was
	// blocked along with the empty genre list (the `books` validator then
	// refuses partial repair writes, so the row could never converge).
	if (!oldHasGenres && !newHasGenres) return true
	// Stored genres may only be dropped by an update that supplies its own
	// genre evidence; storing genres and refreshing them stays allowed.
	return newHasGenres
}

/** An empty genre list is not genre evidence on either side (the producer
 * emits `genres: []` for ladder-less books), so an absent `genres` key and
 * an empty list are the same statement. Both normalize to absent before the
 * field comparison, so a repeated identical observation stays in the equal
 * short-circuit. No redundant $set, no `modified: true` on every accepted
 * fetch. */
function normalizeGenreEvidence(value: unknown): unknown {
	return Array.isArray(value) && value.length === 0 ? undefined : value
}

/** Recursive deep equality: own enumerable properties compared by key
 * (OBJECT key order is irrelevant — `buildEffectiveWrite` merges retained
 * ratings sub-fields after the incoming ones, and the stored row follows
 * `ApiRatingsSchema` order, so an identical refresh can arrive with a
 * different key order), array element order preserved, `undefined`
 * properties compared value-wise (an absent key equals an explicit
 * `undefined`). `Date` values compare by time: a `Date` has no own
 * enumerable keys, so the generic object comparison would call any two
 * distinct dates equal (a changed `releaseDate` would never persist).
 * The schema's other values are plain objects, strings, numbers,
 * booleans, or arrays — no other keyless class instances. Exported as a
 * test seam for the equality-contract regression tests. */
function deepEqualValue(av: unknown, bv: unknown): boolean {
	if (av === bv) return true
	if (av instanceof Date || bv instanceof Date) {
		return av instanceof Date && bv instanceof Date && av.getTime() === bv.getTime()
	}
	if (Array.isArray(av) || Array.isArray(bv)) {
		if (!Array.isArray(av) || !Array.isArray(bv) || av.length !== bv.length) return false
		return av.every((item, i) => deepEqualValue(item, bv[i]))
	}
	if (typeof av === 'object' && typeof bv === 'object' && av !== null && bv !== null) {
		const aObj = av as Record<string, unknown>
		const bObj = bv as Record<string, unknown>
		const keys = new Set([...Object.keys(aObj), ...Object.keys(bObj)])
		for (const key of keys) {
			if (!deepEqualValue(aObj[key], bObj[key])) return false
		}
		return true
	}
	return false
}

/** Deep structural equality over the sanitized public projections. Exported
 * as a test seam for the equality-contract regression tests. */
export function deepEqualBook(a: ApiBook, b: ApiBook): boolean {
	const aObj = a as unknown as Record<string, unknown>
	const bObj = b as unknown as Record<string, unknown>
	const keys = new Set([...Object.keys(aObj), ...Object.keys(bObj)])
	for (const key of keys) {
		const av = key === 'genres' ? normalizeGenreEvidence(aObj[key]) : aObj[key]
		const bv = key === 'genres' ? normalizeGenreEvidence(bObj[key]) : bObj[key]
		if (!deepEqualValue(av, bv)) return false
	}
	return true
}

function sha256Hex(value: string): string {
	return createHash('sha256').update(value).digest('hex')
}

function emptyState(asin: string, region: string): StateDoc {
	return {
		_id: bookKey(asin, region),
		asin,
		region,
		allocatedGeneration: 0,
		acceptedGeneration: 0,
		deleteFence: 0,
		revision: 0,
		assetSequence: 0,
		stateVersion: 0,
		established: false,
		legacyCaptured: false,
		fields: [],
		renditions: []
	} as StateDoc
}

export class BookHistoryStore {
	private client: MongoClient | null = null

	configure(client: MongoClient): void {
		this.client = client
	}

	private requireClient(): MongoClient {
		const client = this.client
		if (!client) throw new Error('BookHistoryStore is not configured with a MongoClient')
		return client
	}

	private collection<T extends Document>(name: string) {
		return this.requireClient().db('audnexus').collection<T>(name)
	}

	/** Shared majority snapshot transaction wrapper. */
	private async withTx<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
		const session = await this.requireClient().startSession()
		try {
			return await session.withTransaction(fn, {
				readConcern: 'snapshot',
				writeConcern: { w: 'majority' },
				readPreference: 'primary'
			})
		} finally {
			await session.endSession()
		}
	}

	// ───────────────────────── identity resolution ─────────────────────────

	/**
	 * Resolve current-book identity inside the caller's transaction.
	 * Fully trusted: exactly one exact-region row and no region-less
	 * competitor; everything else is an unresolved outcome.
	 */
	private async resolveCurrent(
		session: ClientSession,
		asin: string,
		region: string
	): Promise<CurrentResolution> {
		// Non-exact competitors include region-less, null, and
		// non-supported-region rows — every row that is not the exact
		// region for this identity. Counts bound memory to O(1); the
		// trusted row itself is fetched (bounded to one) only when the
		// identity resolves to exactly one exact row and no competitor.
		const booksCol = this.collection<Document>(COLLECTIONS.books)
		const exactCount = await booksCol.countDocuments({ asin, region }, { session })
		const competitorCount = await booksCol.countDocuments(
			{ asin, region: { $nin: SUPPORTED_REGIONS } },
			{ session }
		)
		const trustedBook =
			exactCount === 1 && competitorCount === 0
				? ((
						(await booksCol
							.find({ asin, region }, { session })
							.sort({ _id: 1 })
							.limit(1)
							.toArray()) as Document[]
					)[0] ?? null)
				: null
		return { trustedBook, exactCount, competitorCount }
	}

	private conflictError(asin: string): never {
		throw new ConflictError(`Book history identity conflict for ${asin}`, {
			asin
		})
	}

	// ───────────────────────── shared legacy capture ─────────────────────────

	/**
	 * Archive a still-stored current image as a legacy gallery reference.
	 * Preserves the exact stored string, recognized ID or unparsed key, null
	 * upstream time, unknown rendition; the import time is separate. Never
	 * invents a first-observation date from the import time. Idempotent when
	 * the same stored string already exists. A non-ObjectId source row
	 * cannot satisfy the ObjectId-typed `legacy.sourceBookId`; the typed
	 * capture is skipped after the stored URL is retained as an identity
	 * exception, so a caller that deletes the row loses no image.
	 */
	async captureLegacy(
		session: ClientSession,
		asin: string,
		region: string,
		sourceBook: Document
	): Promise<number> {
		const storedUrl =
			typeof sourceBook.image === 'string' && sourceBook.image ? sourceBook.image : undefined
		if (!storedUrl) return 0
		if (!(sourceBook._id instanceof ObjectId)) {
			await this.recordIdentityException(session, sourceBook)
			return 0
		}
		const imageId = parseArtworkReference(storedUrl)
		const artwork = this.collection<Document>(COLLECTIONS.artwork)
		const legacy = {
			sourceBookId: sourceBook._id,
			storedUrl,
			importedAt: new Date()
		}
		const keyFilter = imageId !== null ? { imageId } : { unparsedKey: sha256Hex(storedUrl) }
		const existing = (
			await artwork
				.find({ asin, region, ...keyFilter } as Document, { session })
				.limit(1)
				.sort({ sequence: 1 })
				.toArray()
		)[0]
		if (existing) {
			// The unique `artwork_unparsed` index already guarantees the same
			// sha256 key per asin+region, and the stored URL lives under
			// `legacy.storedUrl`; a mismatched URL under the same hash is
			// recorded, not fatal.
			if (!existing.legacy) {
				await artwork.updateOne({ _id: existing._id }, { $set: { legacy } }, { session })
			}
			return 0
		}
		const state = (await this.collection<StateDoc>(COLLECTIONS.state).findOne(
			{ _id: bookKey(asin, region) },
			{ session }
		)) as StateDoc | null
		const sequence = (state?.assetSequence ?? 0) + 1
		const doc: Document = { asin, region, sequence, legacy, renditions: [] }
		if (imageId !== null) doc.imageId = imageId
		else doc.unparsedKey = sha256Hex(storedUrl)
		await artwork.insertOne(doc, { session })
		if (state) {
			await this.collection<StateDoc>(COLLECTIONS.state).updateOne(
				{ _id: state._id },
				{ $set: { assetSequence: sequence } },
				{ session }
			)
		}
		return sequence
	}

	/**
	 * Record a region-less (or unresolvable) current row as an identity
	 * exception, preserving the exact stored image string, region state,
	 * and the source book's own origin timestamp.
	 */
	async recordIdentityException(
		session: ClientSession,
		sourceBook: Document,
		opts?: { asinValid?: boolean }
	): Promise<void> {
		const asin = String(sourceBook.asin)
		const hasRegionKey = 'region' in sourceBook && sourceBook.region !== undefined
		const regionState: 'missing' | 'null' | 'value' = !hasRegionKey
			? 'missing'
			: sourceBook.region === null
				? 'null'
				: 'value'
		let region: { state: string; value?: string }
		if (regionState === 'value') {
			region = { state: regionState, value: String(sourceBook.region) }
		} else {
			region = { state: regionState }
		}
		const idValid = sourceBook._id instanceof ObjectId
		const reasons: string[] = []
		if (!idValid) reasons.push('unsupported_id')
		if (opts?.asinValid === false) reasons.push('invalid_asin')
		if (regionState === 'missing') reasons.push('missing_region')
		else if (regionState === 'null') reasons.push('invalid_region')
		else if (!isSupportedRegionValue(sourceBook.region)) reasons.push('invalid_region')
		if (reasons.length === 0) reasons.push('ambiguous_identity')
		// Non-ObjectId source rows (audit/seed: `unsupported_id`) cannot be the
		// collection's `_id`; use a deterministic string key that includes the
		// region value and the source row's own `_id` so distinct rows never
		// share one exception document.
		const exceptionId = idValid
			? sourceBook._id
			: [
					asin,
					regionState,
					regionState === 'value' ? String(sourceBook.region) : '',
					`${typeof sourceBook._id}:${String(sourceBook._id)}`
				].join('::')
		const doc: Document = {
			_id: exceptionId,
			asin,
			region,
			reasons
		}
		if (typeof sourceBook.image === 'string' && sourceBook.image) doc.storedUrl = sourceBook.image
		const createdAt = sourceBook.createdAt
		if (createdAt instanceof Date) doc.importedAt = createdAt
		else if (typeof createdAt === 'string' && !Number.isNaN(Date.parse(createdAt)))
			doc.importedAt = new Date(createdAt)
		await this.collection<Document>(COLLECTIONS.identityException).updateOne(
			{ _id: doc._id },
			{ $set: doc },
			{ upsert: true, session }
		)
	}

	// ───────────────────────── entry points ─────────────────────────

	/**
	 * Atomically create/reuse the state document (insertion-only empty
	 * defaults) and advance `allocatedGeneration` and `stateVersion`.
	 * Identity is resolved before allocation, so a stale create attempt
	 * never signals "reserved". A failed fetch may consume a generation but
	 * establishes no resources.
	 */
	async reserveGeneration(asin: string, region: string): Promise<number> {
		return await this.withTx(async (session) => {
			const resolution = await this.resolveCurrent(session, asin, region)
			if (
				!resolution.trustedBook &&
				(resolution.exactCount > 1 || resolution.competitorCount > 0)
			) {
				this.conflictError(asin)
			}
			const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
			const key = bookKey(asin, region)
			const existing = (await stateCol.findOne({ _id: key }, { session })) as StateDoc | null
			if (!existing) await stateCol.insertOne(emptyState(asin, region), { session })
			const updated = (await stateCol.findOneAndUpdate(
				{ _id: key },
				{ $inc: { allocatedGeneration: 1, stateVersion: 1 } },
				{ session, returnDocument: 'after' }
			)) as StateDoc | null
			if (!updated) throw new Error(`History state missing after reservation for ${key}`)
			if (updated.allocatedGeneration > GENERATION_LIMIT)
				throw new Error(`History generation counter overflow for ${key}`)
			return updated.allocatedGeneration
		})
	}

	/**
	 * Apply an accepted book transactionally. In-transaction outcome order:
	 * identity, stale fence, pre-order, genre-preserving merge, equality
	 * short-circuit, first-touch legacy capture, comparison, asset upserts,
	 * optional revision (at most one for changed fields), current book
	 * write, state watermark. The stale check runs on the transaction's
	 * state snapshot; no generation is consumed for stale work.
	 */
	async persistObservation(input: PersistInput): Promise<PersistResult> {
		const { asin, region, generation, book, defaultedFields, observation } = input
		return await this.withTx(async (session) => {
			const key = bookKey(asin, region)
			const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
			const state = (await stateCol.findOne({ _id: key }, { session })) as StateDoc | null
			const resolution = await this.resolveCurrent(session, asin, region)
			const currentBook = resolution.trustedBook

			if (
				!resolution.trustedBook &&
				(resolution.exactCount > 0 || resolution.competitorCount > 0)
			) {
				this.conflictError(asin)
			}

			// 1. Stale fence: generation no newer than the accepted watermark
			//    or the delete fence → no writes at all.
			if (state && (generation <= state.acceptedGeneration || generation <= state.deleteFence)) {
				return {
					data: toApiBook(currentBook),
					modified: false,
					disposition: 'stale'
				}
			}
			// 2. Pre-order: existing row + future release → transient, no
			// resources.
			if (currentBook && isPreOrderBook(book)) {
				return { data: book, modified: false, disposition: 'transient' }
			}

			// 3. First-touch legacy capture: archive the still-stored image
			// for every accepted run against an existing row, including the
			// equal short-circuit below. May insert an asset and advance
			// assetSequence, which downstream upserts must account for.
			let legacyCaptured = state?.legacyCaptured ?? false
			let newAssetSequence = 0
			if (currentBook && !legacyCaptured) {
				newAssetSequence = await this.captureLegacy(session, asin, region, currentBook)
				legacyCaptured = true
			}
			const baseSequence = Math.max(state?.assetSequence ?? 0, newAssetSequence)

			// 4. Equality re-evaluated against the transaction book. Both
			//    sides normalize through the same constrained projection, so
			//    stored documents (papr-stamped fields, insertion-ordered
			//    keys) compare equally with fresh API books.
			const parsedBook = ApiBookSchema.safeParse(book)
			let normBook = parsedBook.success ? parsedBook.data : book
			const oldApi = toApiBook(currentBook)
			// Per-field explicit series-removal evidence: an observation
			// declaring a series key ABSENT or carrying an explicit null
			// value (the producer's signal for a vanished series). Mixed
			// evidence removes only the declared-absent field.
			const isRemoval = (v: { state: string; value?: unknown }) =>
				v.state === 'absent' || (v.state === 'value' && v.value === null)
			const seriesRemoval = Object.fromEntries(
				observation.fields
					.filter(
						(f) =>
							(f.field === 'seriesPrimary' || f.field === 'seriesSecondary') && isRemoval(f.value)
					)
					.map((f) => [f.field, true])
			)
			// Genre preservation (mirrors PaprAudibleBookHelper.createOrUpdate):
			// regular and background passes
			// are JSON-only, so a ladder-less API response arrives
			// genre-less. Without the merge the genre safeguard below would
			// reject the WHOLE update — every changed field (title, ratings)
			// frozen while the scheduler marks the row checked and re-hits
			// the same rejection on every pass. Merging the stored genres
			// into the incoming book keeps the safeguard intact: a
			// genre-less incoming against a genre-less stored row still
			// passes (nothing to protect), stored genres can only be
			// dropped by an update that carries its own genre evidence
			// (the merge does not apply then), and a fully equal
			// observation stays in the equal short-circuit (the merged
			// book equals the stored projection). The merge is deliberately
			// NOT guarded on the stored row validating as a full ApiBook
			// (oldApi): a legacy row with genres but a missing required
			// field (e.g. description) must keep its genres — skipping the
			// merge there would let a genre-less observation clear them on
			// the write.
			if (
				currentBook &&
				!normBook.genres?.length &&
				isValidStoredGenres(currentBook.genres) &&
				currentBook.genres.length > 0
			) {
				// The splice brings in RAW stored genre objects: stored
				// sub-documents can carry a key order the Zod projection
				// does not, and the equality check's stringify comparison
				// is key-order-sensitive. Re-parse the merged document so
				// the short-circuit compares two sanitized projections
				// (parse failure falls back to the raw merge — the
				// malformed-value fault is surfaced by the write).
				const merged = { ...normBook, genres: currentBook.genres as ApiBook['genres'] }
				const mergedParsed = ApiBookSchema.safeParse(merged)
				normBook = mergedParsed.success ? mergedParsed.data : merged
			}
			// One effective write object: the stored public row plus the
			// incoming book's defined values, with retention for
			// evidence-free fields. The same projection drives the equality
			// check, the $set, and the returned/cached book, so a row and
			// its response never drift. A legacy row that fails the public
			// parse (e.g. no `language`) falls back to the raw document with
			// its internal keys stripped, so its stored values are retained
			// exactly as before.
			const storedSource = currentBook ? (oldApi ?? stripDocMeta(currentBook)) : null
			const { book: writeBook, unset } = buildEffectiveWrite(
				storedSource,
				normBook,
				seriesRemoval,
				// An invalid legacy row may need a required default to become readable.
				oldApi
					? defaultedFields
					: defaultedFields?.filter(
							(field) =>
								storedSource?.[field] !== undefined &&
								ApiBookSchema.shape[field].safeParse(storedSource[field]).success
						)
			)
			if (currentBook && oldApi && deepEqualBook(oldApi, writeBook)) {
				// Equal public projection is still an accepted
				// observation: rendition transitions can change without
				// touching any public field, and an established state
				// with empty baselines (seeded pre-history row) must be
				// initialised from this observation.
				const equalBaselines = this.decodeBaselines(state)
				const equalComparison = compareBookObservation(equalBaselines, observation)
				const equalSequence = await this.upsertArtworkRefs(
					session,
					asin,
					region,
					observation,
					baseSequence
				)
				const revisionAdvance =
					equalComparison.changedFields.length > 0 ? (state?.revision ?? 0) + 1 : 0
				if (revisionAdvance > 0) {
					// Rendition-only transition: one revision document.
					await this.insertRevision(
						session,
						asin,
						region,
						revisionAdvance,
						generation,
						observation.observedAt,
						equalComparison
					)
				}
				await this.applyWatermark(
					session,
					asin,
					region,
					state,
					generation,
					observation.observedAt,
					equalComparison,
					legacyCaptured,
					revisionAdvance > 0 ? revisionAdvance : undefined,
					equalSequence
				)
				// An accepted book observation supersedes a backfill skip
				// decision, even an equal-projection no-op: a row marked
				// non-book that keeps refreshing as a book must leave the
				// marker behind, or it would re-enter the skip set on the
				// next walk.
				if ('ratingsBackfillSkip' in currentBook) {
					// Metadata-only cleanup: legacy rows may still lack
					// validator-required fields (createdAt), so bypass
					// document validation for this marker-only update — the
					// same convention as the backfill-skip marker write.
					await this.collection<Document>(COLLECTIONS.books).updateOne(
						{ _id: currentBook._id },
						{ $unset: { ratingsBackfillSkip: 1 } },
						{ session, bypassDocumentValidation: true }
					)
				}
				return { data: oldApi, modified: false, disposition: 'accepted' }
			}
			// Safeguard the MERGED projection (the same object the
			// equality check and the write consume), not the raw
			// incoming book: with the merge applied the merged book
			// carries its own genre evidence, so the guard below only
			// fires when the update genuinely strips stored genres —
			// evaluating the original book would reject every
			// genre-less incoming update and make the merge dead code.
			if (currentBook && oldApi && !genreSafeguardPasses(currentBook, normBook)) {
				// Step 3's first-touch legacy capture already persisted
				// its assetSequence advance to the state row in this
				// transaction, so a later accepted observation cannot
				// re-insert at the same sequence and trip the unique
				// artwork_order index; only the legacyCaptured watermark
				// and the stateVersion bump are non-redundant here.
				// reserveGeneration (the sole caller's precondition)
				// inserts the state doc and state docs are never deleted,
				// so `state` is always present.
				if (!state) throw new Error(`History state missing for ${key}`)
				await stateCol.updateOne(
					{ _id: state._id },
					{ $set: { legacyCaptured, stateVersion: state.stateVersion + 1 } },
					{ session }
				)
				return { data: oldApi, modified: false, disposition: 'rejected' }
			}

			// 5. Compare against same-policy baselines (validated at the
			// read boundary — a malformed stored value is a server fault,
			// not a silent comparison input).
			const comparison = compareBookObservation(this.decodeBaselines(state), observation)
			const changed = comparison.changedFields.length > 0
			const nextRevision = (state?.revision ?? 0) + (changed ? 1 : 0)

			// 6. Gallery asset upserts for every returned rendition,
			//    including unparsed references. `baseSequence` already
			//    accounts for step 3's legacy asset; the result is the
			//    final in-transaction counter.
			const finalSequence = await this.upsertArtworkRefs(
				session,
				asin,
				region,
				observation,
				baseSequence
			)

			// 7. At most one revision document for this observation's
			//    changed fields.
			if (changed) {
				await this.insertRevision(
					session,
					asin,
					region,
					nextRevision,
					generation,
					observation.observedAt,
					comparison
				)
			}

			// 8. Current book: real create or accepted unequal projection.
			const booksCol = this.collection<Document>(COLLECTIONS.books)
			let returned: ApiBook
			if (!currentBook) {
				const now = new Date()
				await booksCol.insertOne(
					{ ...book, _id: new ObjectId(), createdAt: now, updatedAt: now },
					{ session }
				)
				returned = toApiBook(book) ?? book
			} else {
				// `$set` alone cannot clear a field the observation explicitly
				// removed: explicit series-removal evidence already deleted
				// the series keys from `writeBook` (see buildEffectiveWrite),
				// so $unset those keys on the stored row to keep the baseline
				// and the row in step. A series-less observation is UNKNOWN
				// evidence — `writeBook` carries the stored series, so no
				// unset is emitted and the row keeps them.
				const unsetDoc: Record<string, 1> = {}
				for (const field of unset) unsetDoc[field] = 1
				// An accepted book write supersedes a backfill skip decision.
				unsetDoc.ratingsBackfillSkip = 1
				// The books validator requires createdAt (strict, action
				// error). Rows written before that schema existed lack it, so
				// an update leaves the resulting document invalid and every
				// repair — the ratings backfill included — is rejected with
				// "Document failed validation". Supply it once for those rows.
				const createdAt = currentBook.createdAt as Date | undefined
				// `$currentDate` owns `updatedAt`; a `$set` entry on the same
				// path is rejected by the server (code 40), so omit it here.
				const writeContent: Record<string, unknown> = {
					...(writeBook as unknown as Record<string, unknown>)
				}
				delete writeContent.updatedAt
				// The backfill-skip marker is internal: this same update
				// unsets it below, and a `$set` on the same path is
				// rejected by the server (code 40).
				delete writeContent.ratingsBackfillSkip
				await booksCol.updateOne(
					{ _id: currentBook._id },
					{
						$set: {
							...writeContent,
							...(createdAt ? {} : { createdAt: new Date() })
						},
						$unset: unsetDoc,
						$currentDate: { updatedAt: true }
					},
					{ session }
				)
				// Return the same effective projection that was written:
				// evidence-free fields (rating, stored tags/Goodreads,
				// unknown-evidence series) are already merged in. A stored
				// row that fails the public parse leaves `writeBook` as the
				// raw merged document — including the internal
				// ratingsBackfillSkip marker this same update unsets — so
				// strip it from the fallback before returning. A projection
				// that still fails the schema (a legacy non-URL `image` on
				// an old row) is repaired field-by-field so the caller and
				// the Redis cache never receive an unvalidated document.
				const fallback: Record<string, unknown> = {
					...(writeBook as unknown as Record<string, unknown>)
				}
				delete fallback.ratingsBackfillSkip
				let parsed = toApiBook(fallback)
				// Schema-backed pre-pass for the one verified bulk offender:
				// a legacy row whose Mongo-accepted `narrators` array carries
				// an invalid OPTIONAL `asin` on many elements. The repair
				// loop below deletes one leaf per pass and re-validates the
				// FULL document each pass, so N malformed ASINs need O(N)
				// whole-document parses and O(N) JSON.stringify snapshots.
				// This pass strips every invalid `narrators[].asin` in ONE
				// O(N) walk using the SAME `AsinSchema` the repair loop
				// validates through (no second validation convention), then
				// re-validates ONCE. Only the optional `asin` leaf is
				// touched: every valid sibling field (the required `name`)
				// and the array order are preserved, no narrator is dropped,
				// and the loop below is unchanged for every other offender
				// (a non-array `narrators` value, or no narrator-ASIN issue
				// in the list, leaves the document exactly as-is). The gate
				// scans the COMPLETE issue list, not just the first issue:
				// an earlier offender (a persisted legacy non-URL `image`
				// sorts before `narrators` in the schema) must not hide the
				// narrator ASINs, or the quadratic path would remain.
				if (parsed === null && Array.isArray(fallback.narrators)) {
					const issues = ApiBookSchema.safeParse(fallback).error?.issues ?? []
					const hasNarratorAsinIssue = issues.some(
						(issue) =>
							issue.path.length === 3 &&
							issue.path[0] === 'narrators' &&
							typeof issue.path[1] === 'number' &&
							issue.path[2] === 'asin'
					)
					if (hasNarratorAsinIssue) {
						for (const element of fallback.narrators) {
							if (
								typeof element === 'object' &&
								element !== null &&
								'asin' in element &&
								!AsinSchema.safeParse(element.asin).success
							) {
								delete (element as Record<string, unknown>).asin
							}
						}
						parsed = toApiBook(fallback)
					}
				}
				// Drop schema-violating LEAVES one at a time and re-validate
				// (a legacy non-URL `image` is the known offender). Bounded by
				// PROGRESS, not a key count: keep looping while the projection
				// still fails and the pass made progress (the document
				// changed). A stored row with many offenders — e.g. N>12
				// narrators each carrying an invalid optional `asin` — needs
				// one leaf pass per offender, far more than the ~12 ROOT
				// keys, so a key-count bound would exit early and the
				// minimal-projection step would drop whole arrays of stored
				// metadata. The progress check also preserves the no-progress
				// semantics: a reported key that is ALREADY ABSENT (e.g. a
				// required `title` the stored row emptied — Zod re-reports
				// it on the same path forever) deletes nothing, so the pass
				// changes nothing and must not spin the loop.
				// The FULL issue path is descended, not just `path[0]`: a
				// nested offender (e.g. `ratings.goodreads.value`) deletes
				// only the offending leaf, preserving sibling fields a
				// top-level delete would nuke (freshly written valid ratings
				// in the same block). Deleting a leaf can leave the OPTIONAL
				// parent object itself invalid (e.g. `seriesPrimary.name: ''`
				// leaves `{}` behind — `ApiSeriesSchema` requires `name`),
				// and the next parse would then report the MISSING required
				// field, whose path ends at the now-present parent — a
				// leaf delete would find nothing left to remove and the
				// no-progress guard would stop the loop with the parent
				// still in place. So after each leaf delete, climb the
				// ancestor chain (root excluded) and delete any parent the
				// projection still rejects: the same one-deletion-per-pass
				// bound applies, so the climb cannot spin.
				// Progress-bound loop: each pass must change the document
				// (a deletion) to run again; a pass that deletes nothing
				// (an absent/unreachable reported key) breaks.
				for (;;) {
					if (parsed !== null) break
					const snapshot = JSON.stringify(fallback)
					const issue = ApiBookSchema.safeParse(fallback).error?.issues[0]
					if (!issue || issue.path.length === 0) break
					let node: Record<string, unknown> = fallback
					let leaf: string | number | undefined
					// The ancestor chain (root first, leaf's parent last) so
					// a post-delete climb can remove a newly invalid parent.
					// `prefix` is the FULL path of the chain entry's key as
					// seen from the root (e.g. `['narrators', 0]` for the
					// element object inside a `narrators` array): the climb
					// may only remove an ancestor while the projection's
					// NEXT failure is AT that ancestor's exact path (the
					// ancestor itself is now invalid) — never for a failure
					// that merely extends the path into a SIBLING the
					// deletion did not cause.
					const chain: Array<{
						node: Record<string, unknown>
						segment: string | number
						prefix: Array<string | number>
					}> = []
					for (let depth = 0; depth < issue.path.length; depth += 1) {
						const segment = issue.path[depth]
						if (typeof segment !== 'string' && typeof segment !== 'number') break
						if (depth === issue.path.length - 1) {
							leaf = segment
						} else {
							const next = node[segment]
							// A numeric segment descends into an ARRAY
							// element (e.g. issue path `['narrators', 0,
							// 'asin']`): delete the offending leaf INSIDE
							// that element, not the whole array.
							const isElement =
								typeof segment === 'number' &&
								Array.isArray(next) &&
								segment >= 0 &&
								segment < next.length
							// A STRING segment over an array (the `narrators`
							// in `['narrators', 0, 'asin']`) is traversable
							// only when the NEXT segment is a valid index
							// into that array: the numeric element is then
							// descended into with the bounds-checked logic
							// below, so the leaf delete and the climb keep
							// working on the element object.
							const nextSegment = issue.path[depth + 1]
							const isIndexedArrayProperty =
								Array.isArray(next) &&
								depth + 1 < issue.path.length &&
								typeof nextSegment === 'number' &&
								nextSegment >= 0 &&
								nextSegment < next.length
							if (
								typeof next !== 'object' ||
								next === null ||
								(Array.isArray(next) && !isElement && !isIndexedArrayProperty)
							) {
								leaf = undefined
								break
							}
							chain.push({
								node,
								segment,
								// The typeof guard above narrows every
								// traversed segment to string | number.
								prefix: [...issue.path.slice(0, depth), segment] as Array<string | number>
							})
							node = next as Record<string, unknown>
						}
					}
					if (leaf === undefined || !Object.hasOwn(node, String(leaf))) break
					// A numeric leaf over an ARRAY is an ELEMENT: `delete`
					// leaves a HOLE (sparse array), which Zod re-reports at
					// the same index, and the climb then drops the WHOLE
					// array — losing the valid siblings. Splice by index so
					// the array stays DENSE; the next parse validates the
					// remaining elements at their NEW indices (nothing
					// stale is carried forward).
					if (typeof leaf === 'number' && Array.isArray(node)) {
						node.splice(leaf, 1)
					} else {
						delete node[String(leaf)]
					}
					parsed = toApiBook(fallback)
					// Climb: a leaf delete can only invalidate the parent
					// object ITSELF (a required leaf the parent demands,
					// e.g. deleting `seriesPrimary.name` leaves `{}`) — it
					// cannot newly invalidate a SIBLING field. So keep
					// climbing only while the projection's NEXT issue was
					// CAUSED by this deletion: the issue is at the
					// ancestor itself (path == prefix), or it extends the
					// prefix by exactly one segment that is now ABSENT
					// from the parent — Zod reports the missing required
					// field by name, so that is the field we just
					// removed. When the next issue extends the prefix
					// with a PRESENT segment (a sibling with its own
					// invalid value, e.g. `seriesPrimary.position` after
					// `seriesPrimary.asin` was repaired), STOP the climb:
					// the sibling was independently invalid before this
					// deletion and must survive for the outer loop to
					// repair it on a later pass. Each climb step deletes
					// one present key, so the shared progress bound still
					// terminates the loop.
					while (parsed === null) {
						const step = chain.pop()
						if (!step) break
						const nextIssue = ApiBookSchema.safeParse(fallback).error?.issues[0]
						if (nextIssue) {
							const path = nextIssue.path
							const underPrefix =
								path.length >= step.prefix.length && step.prefix.every((p, i) => path[i] === p)
							if (!underPrefix) break
							const isAncestorItself = path.length === step.prefix.length
							let isCausedByDeletion = isAncestorItself
							if (!isAncestorItself && path.length === step.prefix.length + 1) {
								const child = step.node[step.segment]
								isCausedByDeletion =
									typeof child === 'object' &&
									child !== null &&
									!Array.isArray(child) &&
									!Object.hasOwn(child, String(path[step.prefix.length]))
							}
							if (!isCausedByDeletion) break
						}
						if (typeof step.segment === 'number' && Array.isArray(step.node)) {
							step.node.splice(step.segment, 1)
						} else {
							delete step.node[step.segment]
						}
						parsed = toApiBook(fallback)
					}
					// No progress: this pass deleted nothing (an absent or
					// unreachable reported key — e.g. a required `title`
					// the stored row emptied, which Zod re-reports on the
					// same path forever). Break instead of spinning.
					if (JSON.stringify(fallback) === snapshot) break
				}
				if (parsed === null) {
					// Deletion cannot reach a valid projection (the offender is
					// a PRESENT, required field, e.g. `title: ''`): return the
					// minimal validated projection — the subset of stored
					// fields that parses — omitting the unrecoverable fields,
					// instead of casting the raw document.
					const minimal: Record<string, unknown> = {}
					for (const key of Object.keys(fallback)) {
						const candidate = { ...minimal, [key]: fallback[key] }
						if (toApiBook(candidate) !== null) minimal[key] = fallback[key]
					}
					parsed = toApiBook(minimal)
				}
				// The repair loop cannot reach a valid projection when the
				// offender is a PRESENT, required field (no single optional
				// field satisfies the schema's required keys): `minimal`
				// stays empty and `parsed` is null. Never cast `{}` to
				// `ApiBook` — fall back to the validated incoming book (a
				// fresh projection of what was just fetched), then to the
				// stored valid projection, so the caller and the cache
				// never receive an empty object.
				if (parsed === null) {
					parsed = toApiBook(normBook) ?? oldApi
					if (parsed === null) {
						// Neither projection validates: the row's required
						// fields are unrecoverable. The write already
						// committed; return the incoming book (freshest
						// data) so the caller has a non-empty response.
						parsed = normBook as unknown as ApiBook
					}
				}
				returned = parsed
			}

			// 9. Watermark. A fresh state must retain the counter the
			// in-transaction asset inserts (legacy capture, gallery
			// upserts) already advanced.
			await this.applyWatermark(
				session,
				asin,
				region,
				state,
				generation,
				observation.observedAt,
				comparison,
				legacyCaptured,
				nextRevision,
				finalSequence
			)

			return { data: returned, modified: true, disposition: 'accepted' }
		})
	}

	/**
	 * Atomic ratings repair for a `rejected` full-document observation
	 * (the ratings backfill's genre-guard fallback): writes the validated
	 * ratings block directly, revalidating the generation fence INSIDE the
	 * same transaction as the write. The caller's `persistObservation`
	 * already ran its stale check, but that proof is only as fresh as the
	 * separate transaction: a newer generation accepted in between would
	 * otherwise let an older fetch's ratings land. The fence condition
	 * (`acceptedGeneration`/`deleteFence` below the repaired generation,
	 * same inequality as `persistObservation`) is re-asserted as a
	 * CONDITIONAL UPDATE ON THE STATE DOCUMENT in the same transaction: a
	 * superseded generation matches 0 and the whole transaction — the
	 * books write included — is aborted before it commits. The update is
	 * a REAL document modification (a `stateVersion` increment, the same
	 * convention as `applyWatermark` and `deleteCurrent`): a no-op `$set`
	 * of the read value establishes no write conflict, so a superseded
	 * generation could pass the fence while a newer generation advances
	 * the watermarks, and the repair would commit stale ratings. The
	 * books filter itself stays on book-document fields only (the
	 * `acceptedGeneration`/`deleteFence` watermarks live in
	 * `book_history_states`, not on book documents — a fence spread into
	 * the books filter would match zero rows with history enabled).
	 *
	 * Document validation is bypassed deliberately: the target rows are
	 * legacy stubs that already lack validator-required content fields, so
	 * a metadata-only update would be rejected for unrelated missing data.
	 * @returns the repair's result: `superseded: true` when a newer
	 * generation owns the fence (the books write is not attempted — a
	 * race, not a failure, so it is a result, not a throw), otherwise the
	 * books write's `modifiedCount` (0 when a concurrent writer already
	 * handled the row — rated it, superseded the generation, or deleted
	 * the book). Genuine database errors still throw.
	 */
	async persistRatingsRepair(input: {
		asin: string
		region: string
		generation: number
		bookId: ObjectId
		ratings: ApiRatings
	}): Promise<RatingsRepairResult> {
		const { asin, region, generation, bookId, ratings } = input
		const key = bookKey(asin, region)
		return await this.withTx(async (session) => {
			const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
			const state = (await stateCol.findOne({ _id: key }, { session })) as StateDoc | null
			// When a state document exists, re-assert the persistObservation
			// stale fence (same inequality, inverted: the generation is
			// strictly above BOTH watermarks) as a CONDITIONAL UPDATE ON
			// THE STATE DOCUMENT, in the same transaction. The update is a
			// $inc of stateVersion (the store's state-advance convention),
			// so the match of 1 both revalidates the fence atomically
			// against the transaction snapshot AND establishes a write
			// conflict on the state row: a superseded generation matches 0
			// and the repair returns `superseded` (the books write is not
			// attempted), while a real increment also pins the document
			// against a concurrent no-op revalidation. Without a state
			// document nothing can advance the watermarks, so no fence is
			// needed.
			if (state) {
				const fence = await stateCol.updateOne(
					{
						_id: key,
						acceptedGeneration: { $lt: generation },
						deleteFence: { $lt: generation }
					},
					{ $inc: { stateVersion: 1 } },
					{ session }
				)
				if (fence.matchedCount !== 1) return { modified: 0, superseded: true }
			}
			// Book-document fields only: the watermarks above live in
			// book_history_states, and normal book documents lack them.
			const result = await this.collection<Document>(COLLECTIONS.books).updateOne(
				{ _id: bookId, ratings: { $exists: false } },
				{
					$set: { ratings },
					$unset: { ratingsBackfillSkip: '' },
					$currentDate: { updatedAt: true }
				},
				{ session, bypassDocumentValidation: true }
			)
			return { modified: result.modifiedCount, superseded: false }
		})
	}

	/**
	 * Atomic terminal non-book marker for the ratings backfill (the
	 * `ContentTypeMismatchError` path): the persistObservation stale fence
	 * (same inequality) re-asserted as a CONDITIONAL UPDATE ON THE STATE
	 * DOCUMENT in the SAME transaction as the marker write. A separate
	 * superseded-check read proved non-staleness only while that read ran:
	 * a newer generation accepted in between would let a stale batch
	 * result mark the ASIN terminal after a newer refresh accepted it as
	 * a book. The fence condition matches 0 for a superseded generation
	 * and the marker write is not attempted before commit. The state
	 * update is a REAL document modification (a `stateVersion` increment,
	 * the same convention as `persistRatingsRepair`): a no-op $set
	 * establishes no write conflict, so a superseded generation could
	 * pass the fence while a newer generation advances the watermarks.
	 * Document validation is bypassed deliberately: the target rows are
	 * legacy stubs that already lack validator-required content fields.
	 * @returns the marker's result: `superseded: true` when a newer
	 * generation owns the fence (the marker write is not attempted — a
	 * race, not a failure, so it is a result, not a throw), otherwise the
	 * marker write's `modifiedCount` (0 when a concurrent writer already
	 * handled the row — rated it, superseded the generation, or marked it).
	 */
	async markNonBook(input: {
		asin: string
		region: string
		generation: number
		bookId: ObjectId
		contentType: string
	}): Promise<RatingsRepairResult> {
		const { asin, region, generation, bookId, contentType } = input
		const key = bookKey(asin, region)
		return await this.withTx(async (session) => {
			const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
			const state = (await stateCol.findOne({ _id: key }, { session })) as StateDoc | null
			if (state) {
				const fence = await stateCol.updateOne(
					{
						_id: key,
						acceptedGeneration: { $lt: generation },
						deleteFence: { $lt: generation }
					},
					{ $inc: { stateVersion: 1 } },
					{ session }
				)
				if (fence.matchedCount !== 1) return { modified: 0, superseded: true }
			}
			const result = await this.collection<Document>(COLLECTIONS.books).updateOne(
				{
					_id: bookId,
					ratings: { $exists: false },
					ratingsBackfillSkip: { $exists: false }
				},
				[
					{
						$set: {
							createdAt: { $ifNull: ['$createdAt', { $toDate: '$_id' }] },
							ratingsBackfillSkip: {
								reason: 'non_book',
								// The upstream `content_delivery_type` is
								// unvalidated catalog data: a `$`-prefixed
								// string would be read as an expression by
								// the aggregation pipeline, so store it as
								// a literal.
								contentType: { $literal: contentType },
								markedAt: new Date()
							}
						}
					}
				],
				{ session, bypassDocumentValidation: true }
			)
			return { modified: result.modifiedCount, superseded: false }
		})
	}

	/**
	 * Read the stored state baselines back through the shared Zod value
	 * schema: a malformed `value` envelope is a server fault (500), never a
	 * silent comparison input. (The store must not import
	 * `#config/models/BookHistory` — that would create a papr cycle — so the
	 * decode is local, mirroring the model's `decodeStateBaselines`.)
	 */
	private decodeBaselines(state: StateDoc | null): HistoryBaselines {
		if (!state) return { fields: [], renditions: [] }
		const fields: FieldBaseline[] = (state.fields ?? []).map((entry) => ({
			field: entry.field,
			policy: entry.policy,
			value: HistoryValueSchema.parse(entry.value),
			baselineAt: entry.baselineAt
		}))
		const renditions: RenditionBaseline[] = (state.renditions ?? []).map((entry) => ({
			rendition: entry.rendition,
			policy: entry.policy,
			imageId: entry.imageId,
			sourceUrl: entry.sourceUrl,
			baselineAt: entry.baselineAt
		}))
		return { fields, renditions }
	}

	/** Insert one immutable revision document for a comparison's changes. */
	private async insertRevision(
		session: ClientSession,
		asin: string,
		region: string,
		revision: number,
		generation: number,
		observedAt: Date,
		comparison: ComparisonResult
	): Promise<void> {
		await this.collection<Document>(COLLECTIONS.revision).insertOne(
			{
				asin,
				region,
				revision,
				generation,
				observedAt,
				changedFields: [...comparison.changedFields],
				policies: comparison.policies,
				changes: comparison.changes
			},
			{ session }
		)
	}

	private async applyWatermark(
		session: ClientSession,
		asin: string,
		region: string,
		state: StateDoc | null,
		generation: number,
		observedAt: Date,
		comparison: ComparisonResult | null,
		legacyCaptured: boolean,
		nextRevision?: number,
		startSequence = 0
	): Promise<void> {
		const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
		const hadBaselines = (state?.fields?.length ?? 0) > 0 || (state?.renditions?.length ?? 0) > 0
		const comparisonHasBaselines =
			(comparison?.fields.length ?? 0) > 0 || (comparison?.renditions.length ?? 0) > 0
		// `startedAt` marks the first source-known live baseline. It is set
		// only when baselines exist after the write (initialized by this
		// observation or retained from prior state); establishment alone —
		// e.g. seed-only or baseline-less acceptance — leaves it unset.
		const startsCoverage = !hadBaselines && comparisonHasBaselines
		if (!state) {
			const fresh = emptyState(asin, region)
			fresh.allocatedGeneration = Math.max(generation, 0)
			fresh.acceptedGeneration = generation
			fresh.established = true
			fresh.legacyCaptured = legacyCaptured
			fresh.assetSequence = Math.max(startSequence, 0)
			fresh.stateVersion = 1
			if (startsCoverage) fresh.startedAt = observedAt
			if (comparison) {
				fresh.fields = comparison.fields
				fresh.renditions = comparison.renditions
				if (comparison.changedFields.length > 0) fresh.revision = 1
			}
			await stateCol.insertOne(fresh, { session })
			return
		}
		const set: Partial<StateDoc> = {
			acceptedGeneration: generation,
			established: true,
			legacyCaptured,
			stateVersion: state.stateVersion + 1
		}
		if (!state.startedAt && startsCoverage) set.startedAt = observedAt
		if (comparison) {
			set.fields = comparison.fields
			set.renditions = comparison.renditions
			set.revision = nextRevision ?? state.revision
		}
		await stateCol.updateOne({ _id: state._id }, { $set: set }, { session })
	}

	/**
	 * Delete the trusted current book transactionally: identity resolution
	 * (exact trusted row, legacy no-region fallback, or conflict), legacy
	 * capture, record the special no-region legacy delete as an identity
	 * exception, delete by verified _id, then state watermark + delete
	 * fence (current `allocatedGeneration`) with stateVersion increment.
	 * `acceptedGeneration` is unchanged; baselines, revisions, and assets
	 * survive.
	 */
	async deleteCurrent(
		asin: string,
		region: string
	): Promise<{ data: DeleteResult; modified: boolean }> {
		const result = await this.withTx(async (session) => {
			const resolution = await this.resolveCurrent(session, asin, region)
			const booksCol = this.collection<Document>(COLLECTIONS.books)

			if (!resolution.trustedBook && resolution.exactCount === 0) {
				// Legacy fallback: a single competitor row (region missing,
				// null, or unsupported — the same definition resolveCurrent
				// counts) and no other competitor.
				if (resolution.competitorCount > 1) this.conflictError(asin)
				const legacy = (
					await booksCol
						.find({ asin, region: { $nin: SUPPORTED_REGIONS } }, { session })
						.limit(1)
						.toArray()
				)[0]
				if (!legacy) {
					const empty: DeleteResult = { acknowledged: true, deletedCount: 0 }
					return empty
				}
				await this.recordIdentityException(session, legacy)
				return (await booksCol.deleteOne({ _id: legacy._id }, { session })) as DeleteResult
			}
			if (!resolution.trustedBook) this.conflictError(asin)
			const trusted = resolution.trustedBook

			const deleteLegacySequence = await this.captureLegacy(session, asin, region, trusted)
			const del = (await booksCol.deleteOne({ _id: trusted._id }, { session })) as DeleteResult

			const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
			const key = bookKey(asin, region)
			const state = (await stateCol.findOne({ _id: key }, { session })) as StateDoc | null
			if (state) {
				await stateCol.updateOne(
					{ _id: state._id },
					{
						$set: {
							deleteFence: state.allocatedGeneration,
							established: true,
							legacyCaptured: true,
							assetSequence: Math.max(state.assetSequence, deleteLegacySequence),
							stateVersion: state.stateVersion + 1
						}
					},
					{ session }
				)
			} else {
				const fresh = emptyState(asin, region)
				fresh.established = true
				fresh.legacyCaptured = true
				fresh.assetSequence = deleteLegacySequence
				fresh.stateVersion = 1
				await stateCol.insertOne(fresh, { session })
			}
			return del
		})
		return { data: result, modified: result.deletedCount > 0 }
	}

	// ───────────────────────── gallery asset upserts ─────────────────────────

	private async upsertArtworkRefs(
		session: ClientSession,
		asin: string,
		region: string,
		observation: BookObservation,
		startSequence: number
	): Promise<number> {
		const observedAt = observation.observedAt
		let nextSequence = startSequence
		const artwork = this.collection<Document>(COLLECTIONS.artwork)
		for (const ref of observation.artwork) {
			const imageId = parseArtworkReference(ref.sourceUrl)
			const keyFilter = imageId !== null ? { imageId } : { unparsedKey: sha256Hex(ref.sourceUrl) }
			const existing = (
				await artwork
					.find({ asin, region, ...keyFilter } as Document, { session })
					.limit(1)
					.sort({ sequence: 1 })
					.toArray()
			)[0]
			const entry: {
				rendition: string
				firstSourceUrl: string
				sourceUrl: string
				firstObservedAt: Date
				observedAt: Date
			} = {
				rendition: ref.rendition,
				firstSourceUrl: ref.sourceUrl,
				sourceUrl: ref.sourceUrl,
				firstObservedAt: observedAt,
				observedAt
			}
			if (existing) {
				const renditions: Array<{
					rendition: string
					firstSourceUrl: string
					sourceUrl: string
					firstObservedAt: Date
					observedAt: Date
				}> = Array.isArray(existing.renditions) ? existing.renditions : []
				const current = renditions.find((r) => r.rendition === ref.rendition)
				if (current) {
					if (current.sourceUrl !== ref.sourceUrl) {
						current.sourceUrl = ref.sourceUrl
						current.observedAt = observedAt
					}
				} else {
					renditions.push(entry)
				}
				await artwork.updateOne({ _id: existing._id }, { $set: { renditions } }, { session })
				continue
			}
			nextSequence += 1
			const doc: Document = {
				asin,
				region,
				sequence: nextSequence,
				renditions: [entry]
			}
			if (imageId !== null) doc.imageId = imageId
			else doc.unparsedKey = sha256Hex(ref.sourceUrl)
			await artwork.insertOne(doc, { session })
		}
		if (nextSequence !== startSequence) {
			// The state document is only absent on the fresh-create path
			// (no prior state row); the caller's `applyWatermark` inserts
			// the state with the final sequence in the same transaction, so
			// skipping the $set here is the intended tolerated-missing case.
			await this.collection<StateDoc>(COLLECTIONS.state).updateOne(
				{ _id: bookKey(asin, region) },
				{ $set: { assetSequence: nextSequence } },
				{ session }
			)
		}
		return nextSequence
	}

	// ───────────────────── activation gate ─────────────────────

	/**
	 * Prove the deployment is ready for recording: replica set, all named
	 * index definitions present with matching keys/uniqueness, and one
	 * transactional full-shape probe row inserted + deleted in a committed
	 * majority transaction (leaving nothing behind, touching no
	 * history/current records).
	 */
	async assertHistoryPrerequisites(): Promise<void> {
		const failure = (): Error =>
			new Error(
				'BOOK_HISTORY_ENABLED requires a transaction-capable MongoDB replica set and prepared history indexes'
			)
		let helloName: string | undefined
		try {
			const hello = (await this.requireClient().db('admin').command({ hello: 1 })) as {
				setName?: string
			}
			helloName = hello.setName
		} catch {
			throw failure()
		}
		if (!helloName) throw failure()
		const db = this.requireClient().db('audnexus')
		try {
			assertRequiredIndexes(
				await inspectIndexes(
					db,
					DATABASE_INDEXES.filter((index) => index.requiredBy.includes('history'))
				)
			)
		} catch (error) {
			if (error instanceof IndexRequirementError) throw failure()
			throw error
		}
		const probeId = `probe-${randomUUID()}`
		try {
			// The probe rides on the seed-progress collection by design: it
			// needs any history-owned, transaction-capable collection, and
			// this one is always present once `prepare` has run.
			const probe = this.collection<SeedProgressDoc>(COLLECTIONS.seedProgress)
			await this.withTx(async (session) => {
				const now = new Date()
				await probe.insertOne(
					{ _id: probeId, runId: probeId, completed: false, startedAt: now, updatedAt: now },
					{ session }
				)
				await probe.deleteOne({ _id: probeId }, { session })
			})
		} catch {
			throw failure()
		}
	}

	// ───────────────────── seed progress (shared with CLI) ─────────────────────

	static get seedProgressId(): string {
		return SEED_PROGRESS_ID
	}

	/** Run work inside the store's majority snapshot transaction. */
	async withSeedTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
		return this.withTx(fn)
	}

	/** Signals a seed worker whose run was superseded by `--restart`. */
	static readonly SUPERSEDED = 'Seed run superseded'

	/**
	 * Seed one source row inside the caller's transaction: reread it by
	 * verified `_id` (skip deleted rows), re-resolve identity, merge only
	 * pending state plus the legacy reference for trusted identities
	 * (`established=true`, even without a stored image), or upsert an
	 * unscoped identity exception for unresolved/duplicate identities.
	 * Never copies editorial values into baselines, never emits a revision,
	 * never changes current metadata/timestamps, and never resets
	 * `legacyCaptured`. The singleton checkpoint's `runId` is re-read inside
	 * the transaction; a superseded run stops before its next write. The
	 * checkpoint is advanced conditionally (same `runId`, same `_id` bound)
	 * after the row's successful work, in the same transaction. Concurrency
	 * safety: a run superseded mid-flight is detected by the checkpoint
	 * `runId` recheck at the row's start and by the write-conflict abort of
	 * its conditional checkpoint advance (matchedCount 0), so a stale runner
	 * commits no progress after `--restart`.
	 *
	 * Returns the outcome: `captured` (legacy reference stored/merged),
	 * `exception` (unresolvable identity recorded), `noState` (row gone), or
	 * `cleared` (trusted row, no image to retain — state merged only).
	 */
	async seedRow(
		session: ClientSession,
		bookId: ObjectId,
		runId: string
	): Promise<'captured' | 'exception' | 'noState' | 'cleared'> {
		const progress = this.collection<SeedProgressDoc>(COLLECTIONS.seedProgress)
		const checkpoint = (await progress.findOne(
			{ _id: SEED_PROGRESS_ID },
			{ session }
		)) as SeedProgressDoc | null
		if (checkpoint && checkpoint.runId !== runId) {
			throw new Error(BookHistoryStore.SUPERSEDED)
		}
		const row = (await this.collection<Document>(COLLECTIONS.books).findOne(
			{ _id: bookId },
			{ session }
		)) as Document | null
		if (row) {
			const asin = String(row.asin)
			const asinValid = typeof row.asin === 'string' && asin10Regex.test(row.asin)
			if (asinValid) {
				const supported = isSupportedRegionValue(row.region)
				const resolution = supported
					? await this.resolveCurrent(session, asin, row.region as string)
					: { trustedBook: null, exactCount: 0, competitorCount: 1 }
				if (resolution.trustedBook) {
					const image = typeof row.image === 'string' && row.image ? row.image : undefined
					const legacySequence = image
						? await this.captureLegacy(session, asin, row.region as string, row)
						: 0
					const key = bookKey(asin, row.region as string)
					const stateCol = this.collection<StateDoc>(COLLECTIONS.state)
					const state = (await stateCol.findOne({ _id: key }, { session })) as StateDoc | null
					if (state && !state.established) {
						// Merge only a pending state; an established state
						// keeps its counters and baselines untouched.
						await stateCol.updateOne(
							{ _id: key, established: false },
							{
								$set: {
									established: true,
									legacyCaptured: true,
									assetSequence: Math.max(state.assetSequence, legacySequence),
									stateVersion: state.stateVersion + 1
								}
							},
							{ session }
						)
					} else if (!state) {
						const fresh = emptyState(asin, row.region as string)
						fresh.established = true
						fresh.legacyCaptured = true
						fresh.assetSequence = legacySequence
						fresh.stateVersion = 1
						await stateCol.insertOne(fresh, { session })
					}
					return image ? 'captured' : 'cleared'
				}
			}
			await this.recordIdentityException(session, row, { asinValid })
			return 'exception'
		}
		return 'noState'
	}

	/**
	 * Conditionally advance the singleton seed checkpoint inside the
	 * caller's transaction: same `runId` and (when given) the expected
	 * previous watermark. A superseded run cannot advance or complete: its
	 * `runId` no longer matches, its expected watermark no longer matches,
	 * or the in-transaction write conflicts and the whole transaction
	 * aborts. Returns the documents matched (0 means superseded/stale bound).
	 *
	 * The first advance (`expectLastId === null`) is additionally compatible
	 * with a *cooperating* joiner: a runner that joined this run on E11000
	 * (see the `seed()` join path) may find the stored watermark already
	 * advanced past its own expected-null by the run's winner. In that case
	 * the first write is idempotent (re-writing the current watermark), so
	 * matching the stored watermark is allowed — the joiner rebases onto the
	 * winner's progress and continues. Only the `runId` recheck and the
	 * expected-watermark fence on subsequent advances reject a genuinely
	 * superseded/stale runner.
	 */
	async seedCheckpoint(
		session: ClientSession,
		runId: string,
		lastId: ObjectId,
		expectLastId: ObjectId | null
	): Promise<number> {
		const filter: Record<string, unknown> = { _id: SEED_PROGRESS_ID, runId }
		if (expectLastId) {
			if (expectLastId.equals(lastId)) return 0
			filter.lastId = expectLastId
		} else {
			// First advance: require the stored checkpoint to still be at its
			// initial position OR already advanced to the value being written.
			// A cooperating joiner (joined the run on E11000) reads the winner's
			// already-advanced watermark back and must be able to continue
			// idempotently; only a genuinely stale runner is superseded here.
			filter.lastId = { $in: [null, lastId] }
		}
		const result = await this.collection<SeedProgressDoc>(COLLECTIONS.seedProgress).updateOne(
			filter,
			{ $set: { lastId, updatedAt: new Date() } },
			{ session }
		)
		return result.matchedCount
	}

	/**
	 * Mark the singleton seed run completed atomically for its `runId`.
	 * Returns the documents matched (0 means superseded).
	 */
	async seedComplete(session: ClientSession, runId: string): Promise<number> {
		const result = await this.collection<SeedProgressDoc>(COLLECTIONS.seedProgress).updateOne(
			{ _id: SEED_PROGRESS_ID, runId },
			{ $set: { completed: true, updatedAt: new Date() } },
			{ session }
		)
		return result.matchedCount
	}
}
