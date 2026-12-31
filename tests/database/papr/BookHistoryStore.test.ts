// Unit coverage for the activation gate's failure branches. The store is
// exercised in-process against a mocked MongoClient (no Docker, no replica
// set): each case drives one failure of `assertHistoryPrerequisites` and
// asserts the stable startup error, while a fully prepared client passes.

import { describe, expect, test } from 'bun:test'
import { ObjectId } from 'mongodb'

import { DATABASE_INDEXES } from '#config/databaseIndexes'
import { ApiBookSchema } from '#config/types'
import { buildEffectiveWrite } from '#helpers/database/bookWriteProjection'
import { BookHistoryStore, deepEqualBook } from '#helpers/database/papr/BookHistoryStore'
import { parsedBook, parsedBookWithoutGenres } from '#tests/datasets/helpers/books'

const FAILURE =
	'BOOK_HISTORY_ENABLED requires a transaction-capable MongoDB replica set and prepared history indexes'

interface IndexDoc {
	name: string
	key: Record<string, number | 'text'>
	unique?: boolean
	partialFilterExpression?: Record<string, unknown>
}

/** All prepared index definitions exactly as `prepare` creates them. */
const preparedIndexes: Record<string, IndexDoc[]> = {}
for (const def of DATABASE_INDEXES.filter((index) => index.requiredBy.includes('history'))) {
	preparedIndexes[def.collection] ??= []
	preparedIndexes[def.collection].push({
		name: def.name,
		key: { ...def.keys },
		...(def.options.unique === true ? { unique: true } : {}),
		...(def.options.partialFilterExpression
			? { partialFilterExpression: def.options.partialFilterExpression }
			: {})
	})
}

interface MongoShape {
	db(name: string): {
		command(cmd: object): Promise<{ setName?: string } | never>
		listCollections(filter: { name: string }): { toArray(): Promise<unknown[]> }
		runCursorCommand(cmd: { listIndexes: string }): { toArray(): Promise<IndexDoc[]> }
		collection(name: string): {
			listIndexes(): { toArray(): Promise<IndexDoc[]> }
			insertOne(doc: object, opts?: object): Promise<unknown>
			deleteOne(filter: object, opts?: object): Promise<unknown>
			findOne(filter: object, opts?: object): Promise<unknown>
			updateOne(filter: object, update: object, opts?: object): Promise<unknown>
			countDocuments(filter: object, opts?: object): Promise<number>
			find(
				filter: object,
				opts?: object
			): {
				sort(spec: object): { limit(n: number): { toArray(): Promise<unknown[]> } }
				limit(n: number): { sort(spec: object): { toArray(): Promise<unknown[]> } }
				toArray(): Promise<unknown[]>
			}
		}
	}
	startSession(): Promise<{
		withTransaction<T>(fn: (session: { db: () => never }) => Promise<T>): Promise<T>
		endSession(): Promise<void>
	}>
}

/**
 * Build a client mock whose replica set and index state are under test
 * control. `mutate` tweaks the prepared index state per collection before
 * the probe runs; the transaction probe succeeds by default and can be
 * forced to reject.
 */
function clientWith(options: {
	indexes?: Record<string, IndexDoc[]>
	rejectHello?: boolean
	noSetName?: boolean
	rejectTx?: boolean
	stateDoc?: unknown
	updateOneResult?: { modifiedCount: number }
	stateUpdateMatchedCount?: number
	/** Make the STATE document's conditional update throw (a write conflict
	 * from a concurrent acceptance) so the transaction aborts. */
	abortOnStateWrite?: Error
	/** Book rows visible to identity resolution (count + find). */
	currentBooks?: unknown[]
	/** Count per identity-resolution filter (exact vs competitor). */
	booksCount?: (filter: object) => number
}): {
	client: MongoShape
	store: BookHistoryStore
	calls: {
		stateFindOne: object[]
		stateUpdateOne: { filter: object; update: object; opts?: object }[]
		booksUpdateOne: { filter: object; update: object; opts?: object }[]
	}
} {
	const indexes = options.indexes ?? preparedIndexes
	const store = new BookHistoryStore()
	const calls = {
		stateFindOne: [] as object[],
		stateUpdateOne: [] as { filter: object; update: object; opts?: object }[],
		booksUpdateOne: [] as { filter: object; update: object; opts?: object }[]
	}
	const client: MongoShape = {
		db: (name: string) => ({
			command: async () => {
				if (options.rejectHello) throw new Error('not a replica set')
				if (options.noSetName) return {}
				if (name === 'admin') return { setName: 'rs0' }
				return {}
			},
			listCollections: () => ({ toArray: async () => [] }),
			runCursorCommand: (cmd) => ({ toArray: async () => indexes[cmd.listIndexes] ?? [] }),
			collection: (collectionName: string) => ({
				listIndexes: () => ({
					toArray: async () => (indexes[collectionName] ?? []).map((idx) => ({ ...idx }))
				}),
				insertOne: async () => {
					if (options.rejectTx) throw new Error('transaction aborted')
				},
				deleteOne: async () => ({}),
				findOne: async (filter: object) => {
					if (collectionName === 'book_history_states') calls.stateFindOne.push(filter)
					return collectionName === 'book_history_states' ? (options.stateDoc ?? null) : null
				},
				updateOne: async (filter: object, update: object, opts?: object) => {
					if (collectionName === 'books') {
						calls.booksUpdateOne.push({ filter, update, opts })
						return { modifiedCount: options.updateOneResult?.modifiedCount ?? 1 }
					}
					if (collectionName === 'book_history_states') {
						calls.stateUpdateOne.push({ filter, update, opts })
						if (options.abortOnStateWrite) throw options.abortOnStateWrite
						return { matchedCount: options.stateUpdateMatchedCount ?? 1 }
					}
					return {}
				},
				countDocuments: async (filter: object) =>
					options.booksCount ? options.booksCount(filter) : 0,
				find: () => {
					const docs = options.currentBooks ?? []
					const end = { toArray: async () => docs }
					return {
						sort: () => ({ limit: () => end }),
						limit: () => ({ sort: () => end }),
						toArray: async () => docs
					}
				}
			})
		}),
		startSession: async () => ({
			withTransaction: async (fn: (session: { db: () => never }) => Promise<unknown>) => fn({}),
			endSession: async () => {}
		})
	}
	store.configure(client as never)
	return { client, store, calls }
}

/** Force one prepared index definition to mismatch the store's comparison. */
function mutateIndex(
	collection: string,
	name: string,
	mutate: (idx: IndexDoc) => void
): Record<string, IndexDoc[]> {
	const indexes: Record<string, IndexDoc[]> = {}
	for (const [col, docs] of Object.entries(preparedIndexes)) {
		indexes[col] = docs.map((idx) => {
			const copy = { ...idx, key: { ...idx.key } }
			if (col === collection && idx.name === name) mutate(copy)
			return copy
		})
	}
	return indexes
}

describe('assertHistoryPrerequisites', () => {
	test('passes when the replica set and every prepared index match', async () => {
		const { store } = clientWith({})
		await expect(store.assertHistoryPrerequisites()).resolves.toBeUndefined()
	})

	test('fails when the hello command rejects (no replica set)', async () => {
		const { store } = clientWith({ rejectHello: true })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails when hello reports no setName', async () => {
		const { store } = clientWith({ noSetName: true })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails when a prepared index is missing entirely', async () => {
		// Rename AND break the keys: an equivalent index under another name
		// satisfies the definition, so a genuinely missing one must differ.
		const indexes = mutateIndex('book_history_revisions', 'history_revision', (idx) => {
			idx.name = 'renamed-away'
			idx.key = { asin: 1, region: 1, revision: -1 }
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('adopts equivalent production book lookup names', async () => {
		const indexes = mutateIndex('books', 'history_book_lookup', (idx) => {
			idx.name = 'asin_1_region_1'
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).resolves.toBeUndefined()
	})

	test('passes when an equivalent index exists under another name', async () => {
		const indexes = mutateIndex('book_history_revisions', 'history_revision', (idx) => {
			idx.name = 'generated-name'
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).resolves.toBeUndefined()
	})

	test('fails on a key mismatch for a same-name index', async () => {
		const indexes = mutateIndex('book_history_revisions', 'history_revision', (idx) => {
			idx.key = { asin: 1, region: 1, revision: -1 }
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails on a reordered same-name index (key order determines the prefix)', async () => {
		// Same fields+directions, different ORDER: an unordered key
		// comparison would accept it, but {region:1, asin:1, revision:1}
		// cannot serve the {asin:1, region:1, revision:1} prefix scan.
		const indexes = mutateIndex('book_history_revisions', 'history_revision', (idx) => {
			idx.key = { region: 1, asin: 1, revision: 1 }
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails when the unique flag is missing on a non-_id unique index', async () => {
		const indexes = mutateIndex('book_history_revisions', 'history_revision', (idx) => {
			delete idx.unique
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails when a non-unique index is unique', async () => {
		const indexes = mutateIndex('books', 'history_book_lookup', (idx) => {
			idx.unique = true
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails on a missing partial filter expression', async () => {
		const indexes = mutateIndex('book_artwork', 'artwork_image', (idx) => {
			delete idx.partialFilterExpression
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails on a different partial filter expression', async () => {
		const indexes = mutateIndex('book_artwork', 'artwork_image', (idx) => {
			idx.partialFilterExpression = { imageId: { $type: 'string' }, unparsedKey: { $exists: true } }
		})
		const { store } = clientWith({ indexes })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})

	test('fails when the transactional probe cannot commit', async () => {
		const { store } = clientWith({ rejectTx: true })
		await expect(store.assertHistoryPrerequisites()).rejects.toThrow(FAILURE)
	})
})

describe('repeated-observation equality (no-evidence genre forms)', () => {
	test('an identical second observation with stored `genres: []` is NOT modified', () => {
		// The merge omits the genres key when neither side has evidence,
		// so the merged write doc has no `genres` while the stored row
		// carries `genres: []`: absent must compare equal to empty, or
		// every identical observation repeats the write with
		// `modified: true`.
		const stored = ApiBookSchema.parse({
			...parsedBookWithoutGenres,
			genres: []
		})
		const incoming = ApiBookSchema.parse({ ...parsedBookWithoutGenres })
		expect(deepEqualBook(stored, incoming)).toBe(true)
	})
	test('an identical second observation with the genres key absent is NOT modified', () => {
		// Symmetric direction: stored row without the key at all vs
		// incoming carrying an explicit empty list.
		const stored = ApiBookSchema.parse({ ...parsedBookWithoutGenres })
		const incoming = ApiBookSchema.parse({
			...parsedBookWithoutGenres,
			genres: []
		})
		expect(deepEqualBook(stored, incoming)).toBe(true)
	})
	test('real genre differences are still reported', () => {
		const stored = ApiBookSchema.parse({ ...parsedBookWithoutGenres, genres: [] })
		const incoming = ApiBookSchema.parse({ ...parsedBookWithoutGenres, genres: parsedBook.genres })
		expect(deepEqualBook(stored, incoming)).toBe(false)
	})
	test('a changed releaseDate is NOT equal (Date compares by value)', () => {
		// A `Date` has no own enumerable keys, so the generic object
		// comparison would call any two distinct dates equal — a changed
		// `releaseDate` (which `ApiBookSchema` carries as a `Date`) would
		// never persist. The equality contract must compare dates by
		// value so a changed date is reported as a difference.
		const stored = ApiBookSchema.parse({ ...parsedBook })
		const incoming = ApiBookSchema.parse({
			...parsedBook,
			releaseDate: new Date('2019-03-01T00:00:00.000Z')
		})
		expect(deepEqualBook(stored, incoming)).toBe(false)
	})
	test('identical releaseDate values ARE equal (Date compares by value)', () => {
		// Symmetric direction: two `Date` instances with the same time
		// compare equal even though they are distinct objects (identity
		// alone would call them unequal).
		const stored = ApiBookSchema.parse({ ...parsedBook })
		const incoming = ApiBookSchema.parse({
			...parsedBook,
			releaseDate: new Date(parsedBook.releaseDate.getTime())
		})
		expect(deepEqualBook(stored, incoming)).toBe(true)
	})
	test('the effective write keeps a stored empty genres list when neither side has genre evidence', () => {
		// The production write path (`buildEffectiveWrite`, used by
		// `persistObservation` for the $set and the returned projection):
		// a stored `genres: []` is a real key the row retains, so the
		// effective write must keep it (not drop the key) when the
		// incoming book carries no genre evidence.
		const stored = ApiBookSchema.parse({ ...parsedBookWithoutGenres, genres: [] })
		const incoming = ApiBookSchema.parse({ ...parsedBookWithoutGenres })
		const { book: writeBook } = buildEffectiveWrite(stored, incoming, {})
		expect(writeBook.genres).toEqual([])
	})
})

describe('persistRatingsRepair', () => {
	const input = {
		asin: 'B079LRSMNN',
		region: 'us',
		generation: 9,
		bookId: new ObjectId('5c8f8f8f8f8f8f8f8f8f8f01'),
		ratings: { value: '4.6', numRatings: 120, numReviews: 8 }
	}

	test('enforces the generation fence on the state document, not the books filter', async () => {
		// A state document exists (a reserved history state): the fence is
		// a conditional update on book_history_states, atomically in the
		// same transaction as the books write.
		const { store, calls } = clientWith({
			stateDoc: {
				_id: 'us:B079LRSMNN',
				acceptedGeneration: 5,
				deleteFence: 0,
				stateVersion: 4
			}
		})
		const result = await store.persistRatingsRepair(input)
		expect(result).toEqual({ modified: 1, superseded: false })
		// The fence (acceptedGeneration AND deleteFence below the repaired
		// generation — the persistObservation stale inequality inverted)
		// is re-asserted on the STATE document, in the same transaction
		// (same session) as the books write.
		expect(calls.stateUpdateOne).toHaveLength(1)
		expect(calls.stateUpdateOne[0].filter).toEqual({
			_id: 'us:B079LRSMNN',
			acceptedGeneration: { $lt: 9 },
			deleteFence: { $lt: 9 }
		})
		expect(calls.stateUpdateOne[0].opts).toEqual({ session: {} })
		// The fence update is a REAL document modification — an increment
		// of stateVersion, the store's state-advance convention. A no-op
		// $set of the read value establishes no write conflict, so a
		// superseded generation could pass the fence and a newer generation
		// advance the watermarks before the repair commits.
		expect(calls.stateUpdateOne[0].update).toEqual({ $inc: { stateVersion: 1 } })
		// The books filter stays on book-document fields only: normal book
		// documents lack the watermarks, so a fence spread into this
		// filter would match zero rows with history enabled.
		expect(calls.booksUpdateOne).toHaveLength(1)
		expect(calls.booksUpdateOne[0].filter).toEqual({
			_id: input.bookId,
			ratings: { $exists: false }
		})
		expect(calls.booksUpdateOne[0].update).toEqual({
			$set: { ratings: input.ratings },
			$unset: { ratingsBackfillSkip: '' },
			$currentDate: { updatedAt: true }
		})
		// Legacy stubs fail the strict validator for unrelated missing
		// content fields: the repair bypasses validation, nothing else does.
		expect(calls.booksUpdateOne[0].opts).toEqual({ session: {}, bypassDocumentValidation: true })
	})

	test('returns superseded and writes no book rows when the fence is lost', async () => {
		// A concurrent accepted-watermark advance in between the
		// persistObservation proof and the repair makes the state fence
		// match 0: the repair must not touch the book document, and the
		// lost fence is a RESULT (`superseded: true`), not a throw — the
		// batch flow tallies it as a race, not a failure.
		const { store, calls } = clientWith({
			stateDoc: { _id: 'us:B079LRSMNN', acceptedGeneration: 12, deleteFence: 0 },
			stateUpdateMatchedCount: 0
		})
		await expect(store.persistRatingsRepair(input)).resolves.toEqual({
			modified: 0,
			superseded: true
		})
		expect(calls.booksUpdateOne).toHaveLength(0)
	})

	test('aborts the whole transaction when a concurrent acceptance conflicts with the fence write', async () => {
		// Concurrency regression: a newer generation accepts an EQUAL
		// projection after the fence read but before the books write. The
		// fence's $inc and the acceptance's watermark advance are
		// concurrent writes to the same state row, so the repair's
		// snapshot transaction aborts on the write conflict and the books
		// write never commits — the repair is superseded, not written.
		const { store, calls } = clientWith({
			stateDoc: {
				_id: 'us:B079LRSMNN',
				acceptedGeneration: 5,
				deleteFence: 0,
				stateVersion: 4
			},
			abortOnStateWrite: new Error('write conflict')
		})
		await expect(store.persistRatingsRepair(input)).rejects.toThrow('write conflict')
		expect(calls.booksUpdateOne).toHaveLength(0)
	})

	test('omits the fence when no history state exists (nothing can supersede the generation)', async () => {
		const { store, calls } = clientWith({ stateDoc: null })
		const result = await store.persistRatingsRepair(input)
		expect(result).toEqual({ modified: 1, superseded: false })
		expect(calls.stateUpdateOne).toHaveLength(0)
		expect(calls.booksUpdateOne[0].filter).toEqual({
			_id: input.bookId,
			ratings: { $exists: false }
		})
	})

	test('propagates a 0-modified outcome (concurrent writer won)', async () => {
		const { store } = clientWith({ updateOneResult: { modifiedCount: 0 } })
		await expect(store.persistRatingsRepair(input)).resolves.toEqual({
			modified: 0,
			superseded: false
		})
	})
})

describe('markNonBook', () => {
	const input = {
		asin: 'B079LRSMNN',
		region: 'us',
		generation: 9,
		bookId: new ObjectId('5c8f8f8f8f8f8f8f8f8f8f01'),
		contentType: 'SinglePartIssue'
	}

	test('writes the marker when the generation is accepted by the fence', async () => {
		// A state document exists and the fence matches (the reserved
		// generation is ahead of the accepted watermarks): the marker write
		// lands in the SAME transaction, and the result is the marker's
		// modifiedCount (1), not a supersede.
		const { store, calls } = clientWith({
			stateDoc: {
				_id: 'us:B079LRSMNN',
				acceptedGeneration: 5,
				deleteFence: 0,
				stateVersion: 4
			}
		})
		const result = await store.markNonBook(input)
		expect(result).toEqual({ modified: 1, superseded: false })
		// The fence is re-asserted on the STATE document (same inequality as
		// persistRatingsRepair), in the same transaction as the marker write.
		expect(calls.stateUpdateOne).toHaveLength(1)
		expect(calls.stateUpdateOne[0].filter).toEqual({
			_id: 'us:B079LRSMNN',
			acceptedGeneration: { $lt: 9 },
			deleteFence: { $lt: 9 }
		})
		expect(calls.stateUpdateOne[0].update).toEqual({ $inc: { stateVersion: 1 } })
		// The marker is a REAL document modification: a conditional
		// pipeline $set of the non-book marker (with the createdAt
		// backfill from the ObjectId timestamp), bypassing document
		// validation for the legacy stub row.
		expect(calls.booksUpdateOne).toHaveLength(1)
		expect(calls.booksUpdateOne[0].filter).toEqual({
			_id: input.bookId,
			ratings: { $exists: false },
			ratingsBackfillSkip: { $exists: false }
		})
		expect(calls.booksUpdateOne[0].update).toEqual([
			{
				$set: {
					createdAt: { $ifNull: ['$createdAt', { $toDate: '$_id' }] },
					ratingsBackfillSkip: {
						reason: 'non_book',
						// The upstream content type is unvalidated catalog
						// data: a `$`-prefixed string would be read as an
						// expression by the aggregation pipeline, so it is
						// stored as a literal.
						contentType: { $literal: input.contentType },
						markedAt: expect.any(Date)
					}
				}
			}
		])
		expect(calls.booksUpdateOne[0].opts).toEqual({
			session: {},
			bypassDocumentValidation: true
		})
	})

	test('returns superseded and writes no marker when the fence is lost', async () => {
		// A concurrent accepted-watermark advance makes the state fence
		// match 0: the marker write must NOT be attempted (the stale batch
		// result would mark the ASIN terminal after a newer refresh
		// accepted it as a book), and the lost fence is a RESULT
		// (`superseded: true`), not a throw — the backfill tallies it as a
		// race, not a failure.
		const { store, calls } = clientWith({
			stateDoc: { _id: 'us:B079LRSMNN', acceptedGeneration: 12, deleteFence: 0 },
			stateUpdateMatchedCount: 0
		})
		await expect(store.markNonBook(input)).resolves.toEqual({
			modified: 0,
			superseded: true
		})
		expect(calls.booksUpdateOne).toHaveLength(0)
	})

	test('omits the fence when no history state exists (nothing can supersede the generation)', async () => {
		// No state document: no watermarks to be superseded by, so the
		// fence is skipped and the marker write proceeds.
		const { store, calls } = clientWith({ stateDoc: null })
		const result = await store.markNonBook(input)
		expect(result).toEqual({ modified: 1, superseded: false })
		expect(calls.stateUpdateOne).toHaveLength(0)
		expect(calls.booksUpdateOne).toHaveLength(1)
	})

	test('propagates a 0-modified outcome (concurrent writer already marked or rated)', async () => {
		const { store } = clientWith({ updateOneResult: { modifiedCount: 0 } })
		await expect(store.markNonBook(input)).resolves.toEqual({
			modified: 0,
			superseded: false
		})
	})
})

describe('persistObservation genre preservation', () => {
	const asin = 'B079LRSMNN'
	const region = 'us'
	const bookId = new ObjectId('5c8f8f8f8f8f8f8f8f8f8f01')
	const genres = [{ asin: '1234567890', name: 'Fiction', type: 'genre' }]

	/** A full, schema-valid book for the incoming observation. */
	function validBook(overrides: Record<string, unknown> = {}) {
		return {
			asin,
			authors: [{ asin: 'B079LRSMNN', name: 'Smith, Doe' }],
			description: 'desc',
			formatType: 'audiobook',
			image: 'https://m.media-amazon.com/images/I/legacy.jpg',
			isAdult: false,
			language: 'en',
			publisherName: 'Publisher',
			rating: '4.5',
			region,
			releaseDate: new Date('2020-01-01T00:00:00.000Z'),
			runtimeLengthMin: 600,
			summary: 'summary',
			title: 'Original Title',
			...overrides
		}
	}

	test('keeps stored genres on a legacy row missing a required field when the incoming observation is genre-less', async () => {
		// Regression: the genre-preserving merge was nested in the
		// `oldApi` guard (the stored row validating as a full ApiBook). A
		// legacy row with genres but a missing required field (e.g.
		// description) fails that validation, so the merge was skipped and
		// an incoming `genres: []` observation cleared the stored genres on
		// the write (the safeguard was skipped by the same guard, so the
		// clear went through). The merge must apply whenever the stored
		// row carries non-empty genres and the incoming book has no genre
		// evidence.
		const legacyDoc = {
			_id: bookId,
			...validBook(),
			genres
		}
		delete (legacyDoc as Record<string, unknown>).description
		const { store, calls } = clientWith({
			currentBooks: [legacyDoc],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: validBook({ title: 'Renamed Title', genres: [] }),
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		expect(calls.booksUpdateOne).toHaveLength(1)
		const update = calls.booksUpdateOne[0].update as {
			$set: Record<string, unknown>
		}
		// The changed title persists WITH the stored genres intact — the
		// genre-less `genres: []` did not clear them.
		expect(update.$set.title).toBe('Renamed Title')
		expect(update.$set.genres).toEqual(genres)
		// The legacy row lacked the validator-required createdAt, so the
		// write supplies it once.
		expect(update.$set.createdAt).toBeInstanceOf(Date)
		// The stored projection that never validated is not what the
		// write carries: the returned data is the merged projection.
		expect(result.data).toMatchObject({ title: 'Renamed Title', genres })
	})

	test('repairs stored null genres with an incoming empty genres list', async () => {
		const storedRow = {
			_id: bookId,
			...validBook(),
			genres: null
		}
		const { store, calls } = clientWith({
			currentBooks: [storedRow],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: validBook({ title: 'Renamed Title', genres: [] }),
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(calls.booksUpdateOne).toHaveLength(1)
		const update = calls.booksUpdateOne[0].update as {
			$set: Record<string, unknown>
		}
		expect(update.$set.genres).toEqual([])
		expect(result.data.genres).toEqual([])
	})

	test('replaces invalid stored genre arrays with an incoming empty genres list', async () => {
		const storedRow = {
			_id: bookId,
			...validBook(),
			genres: [{ asin: 'bad', name: 'Fiction', type: 'genre' }]
		}
		const { store, calls } = clientWith({
			currentBooks: [storedRow],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: validBook({ title: 'Renamed Title', genres: [] }),
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(calls.booksUpdateOne).toHaveLength(1)
		const update = calls.booksUpdateOne[0].update as {
			$set: Record<string, unknown>
		}
		expect(update.$set.genres).toEqual([])
		expect(result.data.genres).toEqual([])
	})

	test('drops malformed stored optional ratings while keeping incoming ratings', async () => {
		const distribution = { five: 1, four: 2, three: 3, two: 4, one: 5 }
		const incomingRatings = {
			value: '4.6',
			numRatings: 11,
			numReviews: 2,
			distribution
		}
		const storedRow = {
			_id: bookId,
			...validBook(),
			ratings: {
				value: '4.5',
				numRatings: 10,
				numReviews: 1,
				distribution,
				performanceDistribution: null,
				storyDistribution: { five: 1 },
				goodreads: null
			}
		}
		const { store, calls } = clientWith({
			currentBooks: [storedRow],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: validBook({ title: 'Renamed Title', ratings: incomingRatings }),
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(calls.booksUpdateOne).toHaveLength(1)
		const update = calls.booksUpdateOne[0].update as {
			$set: Record<string, unknown>
		}
		expect(update.$set.ratings).toEqual(incomingRatings)
		expect(result.data.ratings).toEqual(incomingRatings)
	})

	test('drops malformed stored optional ratings when incoming book omits ratings', async () => {
		const distribution = { five: 1, four: 2, three: 3, two: 4, one: 5 }
		const storedRatings = {
			value: '4.5',
			numRatings: 10,
			numReviews: 1,
			distribution
		}
		const storedRow = {
			_id: bookId,
			...validBook(),
			ratings: {
				...storedRatings,
				goodreads: null,
				performanceDistribution: null,
				storyDistribution: { five: 1 }
			}
		}
		const { store, calls } = clientWith({
			currentBooks: [storedRow],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: validBook({ title: 'Renamed Title' }),
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(calls.booksUpdateOne).toHaveLength(1)
		const update = calls.booksUpdateOne[0].update as {
			$set: Record<string, unknown>
		}
		expect(update.$set.ratings).toEqual(storedRatings)
		expect(result.data.ratings).toEqual(storedRatings)
	})

	test('unsets a schema-invalid stored ratings object when incoming book omits ratings', async () => {
		const storedRow = {
			_id: bookId,
			...validBook(),
			ratings: {
				value: null,
				numRatings: 10,
				numReviews: 1,
				distribution: { five: 1, four: 2, three: 3, two: 4, one: 5 }
			}
		}
		const { store, calls } = clientWith({
			currentBooks: [storedRow],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: validBook({ title: 'Renamed Title' }),
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(calls.booksUpdateOne).toHaveLength(1)
		const update = calls.booksUpdateOne[0].update as {
			$set: Record<string, unknown>
			$unset: Record<string, unknown>
		}
		expect(update.$set).not.toHaveProperty('ratings')
		expect(update.$unset).toHaveProperty('ratings')
		expect(result.data).not.toHaveProperty('ratings')
	})

	test('removes an optional parent left invalid by a nested leaf delete in the fallback repair', async () => {
		// Regression: the fallback repair loop deleted only the PRECISE
		// failing leaf. For a legacy row whose required NESTED leaf is
		// invalid (`seriesPrimary.name: ''`), deleting the `name` leaf
		// left the OPTIONAL parent `seriesPrimary` as `{}` — itself
		// invalid (missing required `name`). The next parse reported the
		// MISSING field, the `hasOwn` guard found nothing left to delete
		// and stopped, the `minimal` projection stayed empty (no partial
		// subset of required fields parses), and the fallback returned
		// the UNMERGED incoming book — losing the stored fields the
		// effective write retained (here, the stored `rating` the
		// genre-less incoming omitted). The loop must continue by
		// removing the now-invalid optional parent so the full merged
		// projection (minus the bad series) is returned.
		const stored = {
			_id: bookId,
			...validBook(),
			genres,
			seriesPrimary: { name: '' }
		}
		const { store, calls } = clientWith({
			currentBooks: [stored],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		// The incoming book is genre-less and omits `rating` (an optional
		// field the stored row carries): the effective write retains the
		// stored `rating`, so only the merged projection has it.
		const incoming = { ...validBook({ title: 'Renamed Title' }) }
		delete incoming.rating
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: incoming,
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		// The returned projection is the MERGED write minus the invalid
		// series: it retains the stored `rating` the incoming omitted and
		// the stored genres, and drops the bad `seriesPrimary` entirely
		// (not just its `name` leaf).
		expect(result.data).toMatchObject({
			title: 'Renamed Title',
			rating: '4.5',
			genres
		})
		expect(result.data).not.toHaveProperty('seriesPrimary')
		// The committed write landed (the merge preserved the stored
		// `rating` into the returned projection — the regression that the
		// leaf-only loop lost it).
		expect(calls.booksUpdateOne).toHaveLength(1)
		expect(calls.booksUpdateOne[0].update.$set).toMatchObject({ title: 'Renamed Title' })
	})

	test('repairs a nested leaf inside an array element without dropping the sibling fields', async () => {
		// Regression: the fallback repair loop's traversal stopped at the
		// array-VALUED segment of an issue path: for `['narrators', 0,
		// 'asin']` the `isElement` guard is false for the STRING segment
		// `narrators` over the `narrators` array, so the check
		// `Array.isArray(next) && !isElement` bailed before the numeric
		// index was ever examined. The leaf could not be deleted, the
		// no-progress guard exited, and the minimal-projection step dropped
		// the whole `narrators` array — losing the VALID narrator names
		// along with the invalid `asin`. The array property must be
		// traversable when the next segment is a valid index, so only the
		// invalid leaf inside the element is deleted.
		const stored = {
			_id: bookId,
			...validBook(),
			genres,
			narrators: [{ asin: '12345', name: 'Valid Narrator' }]
		}
		const { store } = clientWith({
			currentBooks: [stored],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		// The incoming book is genre-less and omits `narrators`: the
		// effective write retains the stored narrators, so only the merged
		// projection carries the invalid `asin` leaf.
		const incoming = { ...validBook({ title: 'Renamed Title' }) }
		delete incoming.rating
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: incoming,
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		// The returned projection is the merged write minus ONLY the
		// invalid `asin` leaf: the narrator element survives with its
		// VALID `name`, not dropped as part of the whole array.
		expect(result.data).toMatchObject({ title: 'Renamed Title', genres })
		expect(result.data).toEqual(
			expect.objectContaining({ narrators: [{ name: 'Valid Narrator' }] })
		)
		expect(ApiBookSchema.safeParse(result.data).success).toBe(true)
	})

	test('removes a malformed array element by index, preserving the valid siblings', async () => {
		// Regression: a numeric leaf over an array (a malformed narrator
		// ELEMENT) was removed with `delete`, leaving a HOLE (sparse
		// array). Zod 4 re-reports the hole at the same index, the
		// prefix check passes, and the climb drops the ENTIRE `narrators`
		// array — losing the VALID sibling narrator. The element must be
		// removed by index (splice) so the array stays dense and the
		// valid narrator survives the repair.
		const stored = {
			_id: bookId,
			...validBook(),
			genres,
			narrators: [{ name: '' }, { name: 'Valid Narrator' }]
		}
		const { store } = clientWith({
			currentBooks: [stored],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		// The incoming book is genre-less and omits `narrators`: the
		// effective write retains the stored narrators, so only the merged
		// projection carries the malformed element.
		const incoming = { ...validBook({ title: 'Renamed Title' }) }
		delete incoming.rating
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: incoming,
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		// The malformed element (empty `name`) is gone; the VALID
		// narrator survives — not dropped with the whole array.
		expect(result.data).toMatchObject({ title: 'Renamed Title', genres })
		expect(result.data).toEqual(
			expect.objectContaining({ narrators: [{ name: 'Valid Narrator' }] })
		)
		expect(ApiBookSchema.safeParse(result.data).success).toBe(true)
	})

	test('repairs an independently invalid sibling field without dropping the whole optional parent', async () => {
		// Regression: the climb's prefix check conflated 'the next error
		// is under the ancestor' with 'the next error was CAUSED by this
		// deletion'. For `seriesPrimary: { name, asin: 123, position: 456 }`
		// the loop deleted the invalid `asin` leaf; the NEXT error
		// (`seriesPrimary.position`) shared the prefix, so the climb
		// dropped the WHOLE `seriesPrimary` — losing the VALID `name`,
		// even though `position` was independently repairable by the
		// outer loop on a later pass. A deletion can only invalidate the
		// parent object ITSELF, never a sibling field: the climb must
		// stop when the next error extends the prefix with a PRESENT
		// segment.
		const stored = {
			_id: bookId,
			...validBook(),
			genres,
			seriesPrimary: { name: 'Valid Series', asin: 123, position: 456 }
		}
		const { store } = clientWith({
			currentBooks: [stored],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		// The incoming book is genre-less and omits `seriesPrimary`: the
		// effective write retains the stored series, so only the merged
		// projection carries the invalid leaves.
		const incoming = { ...validBook({ title: 'Renamed Title' }) }
		delete incoming.rating
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: incoming,
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		// `seriesPrimary` SURVIVES with its valid `name` intact; BOTH
		// invalid leaves (`asin`, `position`) are repaired away — not the
		// whole series dropped.
		expect(result.data).toMatchObject({ title: 'Renamed Title', genres })
		expect(result.data).toEqual(
			expect.objectContaining({ seriesPrimary: { name: 'Valid Series' } })
		)
		expect(ApiBookSchema.safeParse(result.data).success).toBe(true)
	})

	test('repairs more invalid leaves than the document has root keys', async () => {
		// Regression: the loop was bounded by the ROOT key count (~12).
		// A stored row with N>12 narrators each carrying an invalid
		// optional `asin` needs one leaf pass per narrator; the old bound
		// exited early and the minimal-projection step dropped the WHOLE
		// `narrators` array, losing the stored metadata. The loop must be
		// bounded by progress (the document changed) so every offender is
		// repaired and the array is preserved.
		const narrators = Array.from({ length: 18 }, (_, i) => ({
			name: `Narrator ${i}`,
			asin: 12345
		}))
		const stored = {
			_id: bookId,
			...validBook(),
			genres,
			narrators
		}
		// The fixture MUST exceed the repair document's ROOT key count:
		// the stored row carries every `validBook()` field plus `genres`
		// and `narrators` (16 root keys), so the invalid-leaf count has
		// to be strictly above it for a key-count bound to be
		// insufficient — 18 invalid `asin` leaves > 16 root keys.
		expect(narrators.length).toBeGreaterThan(Object.keys(stored).length)
		const { store } = clientWith({
			currentBooks: [stored],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		// The incoming book is genre-less and omits `narrators`: the
		// effective write retains the stored narrators, so only the merged
		// projection carries the invalid `asin` leaves.
		const incoming = { ...validBook({ title: 'Renamed Title' }) }
		delete incoming.rating
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: incoming,
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		// ALL 18 narrators survive with their names; every invalid
		// `asin` leaf is repaired away — the array is not dropped.
		expect(result.data).toMatchObject({ title: 'Renamed Title', genres })
		const keptNarrators = result.data.narrators
		expect(keptNarrators).toHaveLength(18)
		expect(keptNarrators?.map((n) => n.name)).toEqual(narrators.map((n) => n.name))
		expect(ApiBookSchema.safeParse(result.data).success).toBe(true)
	})

	test('strips validator-accepted malformed ASINs from a mixed valid/invalid narrator array in one pass, even when an earlier offender (invalid image) sorts first', async () => {
		// Consumer-path coverage for the verified bulk offender: a Mongo-
		// accepted legacy row whose `narrators` array mixes VALID narrators
		// with elements whose OPTIONAL `asin` fails the validator (a
		// string that `AsinSchema` rejects — e.g. a 9-digit number, a
		// non-ASIN label, a number). The schema-backed pre-pass must strip
		// ONLY those invalid `asin` leaves in one O(N) walk: the valid
		// narrators and their valid ASINs survive UNCHANGED, the valid
		// sibling `name` fields survive on every element, the array order
		// is preserved, and no narrator is dropped.
		//
		// The stored row ALSO carries a legacy non-URL `image` — an EARLIER
		// offender: `image` is declared before `narrators` in
		// `ApiBookSchema`, so the image issue sorts FIRST in the Zod issue
		// list. The pre-pass gate must scan the COMPLETE issue list (not
		// just the first issue) to find the narrator-ASIN path, or the
		// quadratic one-leaf-per-pass path would remain. After the pre-pass
		// strips the narrator ASINs, the repair loop removes the invalid
		// `image` leaf. The final projection must validate, carry no
		// `image`, and retain every narrator with its valid ASIN intact.
		const narrators = [
			{ asin: 'B079LRSMNN', name: 'Valid ASIN Narrator' },
			{ asin: '123456789', name: 'Nine Digit Narrator' },
			{ asin: 'not-an-asin', name: 'Label Narrator' },
			{ name: 'No ASIN Narrator' },
			{ asin: 12345, name: 'Numeric ASIN Narrator' },
			{ asin: 'B000000001', name: 'Second Valid Narrator' }
		]
		const stored = {
			_id: bookId,
			...validBook(),
			image: 'legacy-non-url',
			genres,
			narrators
		}
		const { store } = clientWith({
			currentBooks: [stored],
			booksCount: (filter: object) =>
				JSON.stringify(filter) === JSON.stringify({ asin, region }) ? 1 : 0
		})
		// The incoming book is genre-less and omits `narrators` AND
		// `image`: the effective write retains the stored narrators (so the
		// merged projection carries the invalid `asin` leaves) and the
		// stored invalid `image` (so the image issue is present and sorts
		// before the narrator issues).
		const incoming = { ...validBook({ title: 'Renamed Title' }) }
		delete incoming.rating
		delete incoming.image
		const now = new Date('2026-11-16T00:00:00.000Z')
		const result = await store.persistObservation({
			asin,
			region,
			generation: 3,
			book: incoming,
			observation: {
				observedAt: now,
				apiReceivedAt: now,
				responseGroups: ['product_desc'],
				requestedRenditions: ['default'],
				fields: [
					{
						field: 'title',
						policy: 'editorial:title:v1',
						value: { state: 'value', value: 'Renamed Title' },
						source: 'audible_api'
					}
				],
				artwork: []
			}
		})
		expect(result.disposition).toBe('accepted')
		expect(result.modified).toBe(true)
		// Every narrator SURVIVES with its `name` intact and the array
		// ORDER preserved — no narrator is dropped.
		expect(result.data).toMatchObject({ title: 'Renamed Title', genres })
		const keptNarrators = result.data.narrators
		expect(keptNarrators).toHaveLength(6)
		expect(keptNarrators?.map((n) => n.name)).toEqual(narrators.map((n) => n.name))
		// The VALID ASINs survive unchanged; the malformed ones are gone.
		expect(keptNarrators?.[0]).toEqual({ asin: 'B079LRSMNN', name: 'Valid ASIN Narrator' })
		expect(keptNarrators?.[1]).toEqual({ name: 'Nine Digit Narrator' })
		expect(keptNarrators?.[2]).toEqual({ name: 'Label Narrator' })
		expect(keptNarrators?.[3]).toEqual({ name: 'No ASIN Narrator' })
		expect(keptNarrators?.[4]).toEqual({ name: 'Numeric ASIN Narrator' })
		expect(keptNarrators?.[5]).toEqual({ asin: 'B000000001', name: 'Second Valid Narrator' })
		// The early invalid `image` is repaired away by the loop (the
		// pre-pass touches only narrator ASINs).
		expect(result.data).not.toHaveProperty('image')
		// The returned projection validates as a full ApiBook.
		expect(ApiBookSchema.safeParse(result.data).success).toBe(true)
	})
})
