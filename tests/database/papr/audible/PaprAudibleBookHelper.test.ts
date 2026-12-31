import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'

import { createMockLogger } from '#tests/setup/mockLogger'

const mockUpdateOne = mock()
const mockFindOne = mock()
const mockInsertOne = mock()
const mockDeleteOne = mock()
const mockFind = mock()
// The aggregation-pipeline writes (ratings merge, malformed-ratings repair)
// go through the NATIVE collection: a separate mock so a test can prove the
// pipeline did NOT also land on the papr model's `updateOne` (whose
// `timestampUpdateFilter` would transform the pipeline array into a
// replacement document).
const mockNativeUpdateOne = mock()

mock.module('#config/models/Book', () => ({
	default: {
		updateOne: mockUpdateOne,
		findOne: mockFindOne,
		insertOne: mockInsertOne,
		deleteOne: mockDeleteOne,
		find: mockFind,
		collection: {
			updateOne: mockNativeUpdateOne
		}
	}
}))

const mockIsEqualData = mock()

mock.module('#helpers/utils/shared', () => ({
	default: class SharedHelper {
		isEqualData = mockIsEqualData
	}
}))

import type { FastifyBaseLogger } from 'fastify'

import type { BookDocument } from '#config/models/Book'
import { ApiBookSchema, ApiQueryString } from '#config/types'
import * as checkers from '#config/typing/checkers'
import PaprAudibleBookHelper from '#helpers/database/papr/audible/PaprAudibleBookHelper'
import {
	bookWithoutGenresWithoutProjection,
	bookWithoutProjection,
	parsedBook,
	parsedBookWithoutGenres,
	ratings
} from '#tests/datasets/helpers/books'


/**
 * The aggregation-pipeline update a ratings-bearing write issues: every
 * evidence value is stored as a `$literal` (plain catalog data, never an
 * expression), the incoming ratings ride as a `$mergeObjects` merge over
 * the stored `ratings` (the incoming operand `$literal`-wrapped too), and
 * `$$NOW` computes `updatedAt` (`$currentDate` is not a pipeline stage).
 */
const expectedRatingsPipeline = (
	evidence: Record<string, unknown>
): Record<string, unknown>[] => {
	const evidenceLiterals: Record<string, unknown> = {}
	for (const [field, value] of Object.entries(evidence)) {
		evidenceLiterals[field] = { $literal: value }
	}
	return [
		{
			$set: {
				...evidenceLiterals,
				ratings: {
					$mergeObjects: [
						{
							$cond: [
								{ $eq: [{ $type: '$ratings' }, 'object'] },
								'$ratings',
								{}
							]
						},
						{
							$literal: {
								value: ratings.value,
								numRatings: ratings.numRatings,
								numReviews: ratings.numReviews,
								distribution: ratings.distribution,
								performanceDistribution: ratings.performanceDistribution,
								storyDistribution: ratings.storyDistribution
							}
						}
					]
				},
				createdAt: bookWithoutProjection._id.getTimestamp(),
				// The merge branch $sets a literal `new Date()` (a valid
				// pipeline value); only the REPAIR branch uses `$$NOW`.
				updatedAt: expect.any(Date)
			}
		},
		{ $unset: ['ratingsBackfillSkip'] }
	]
}

let asin: string
let helper: PaprAudibleBookHelper
let options: ApiQueryString

beforeEach(() => {
	mockUpdateOne.mockReset()
	mockNativeUpdateOne.mockReset()
	mockFindOne.mockReset()
	mockInsertOne.mockReset()
	mockDeleteOne.mockReset()
	mockFind.mockReset()
	mockIsEqualData.mockReset()
	asin = parsedBook.asin
	options = {
		region: 'us',
		seedAuthors: undefined,
		update: '1'
	}
	helper = new PaprAudibleBookHelper(asin, options)

	const updateResult = {
		acknowledged: true,
		matchedCount: 1,
		modifiedCount: 1,
		upsertedCount: 0,
		upsertedId: bookWithoutProjection._id
	}
	mockUpdateOne.mockResolvedValue(updateResult)
	mockNativeUpdateOne.mockResolvedValue(updateResult)
	mockFindOne.mockResolvedValue(bookWithoutProjection)
	mockInsertOne.mockResolvedValue(bookWithoutProjection)
	spyOn(checkers, 'isBookDocument').mockReturnValue(true)
})

describe('PaprAudibleBookHelper should', () => {
	test('setup constructor correctly', () => {
		expect(helper.asin).toBe(asin)
		expect(helper.options).toBe(options)
	})
	test('create', async () => {
		const obj = { data: parsedBook, modified: true }
		mockFindOne.mockResolvedValueOnce(parsedBook as unknown as BookDocument)
		helper.setData(parsedBook)

		await expect(helper.create()).resolves.toEqual(obj)
		expect(mockInsertOne).toHaveBeenCalledWith(parsedBook)
		expect(mockFindOne).toHaveBeenCalledWith({
			asin: asin,
			$or: [{ region: { $exists: false } }, { region: options.region }]
		})
	})
	test('delete', async () => {
		const obj = { data: { acknowledged: true, deletedCount: 1 }, modified: true }
		mockDeleteOne.mockResolvedValue(obj.data)
		await expect(helper.delete()).resolves.toEqual(obj)
		expect(mockDeleteOne).toHaveBeenCalledWith({
			asin: asin,
			$or: [{ region: { $exists: false } }, { region: options.region }]
		})
	})
	test('findOne', async () => {
		const obj = { data: bookWithoutProjection, modified: false }
		await expect(helper.findOne()).resolves.toEqual(obj)
		expect(mockFindOne).toHaveBeenCalledWith({
			asin: asin,
			$or: [{ region: { $exists: false } }, { region: options.region }]
		})
	})
	test('findOne returns null if it is not a BookDocument', async () => {
		const obj = { data: null, modified: false }
		mockFindOne.mockResolvedValueOnce(null)
		spyOn(checkers, 'isBookDocument').mockReturnValueOnce(false)
		await expect(helper.findOne()).resolves.toEqual(obj)
		expect(mockFindOne).toHaveBeenCalledWith({
			asin: asin,
			$or: [{ region: { $exists: false } }, { region: options.region }]
		})
	})
	test('findOneWithProjection', async () => {
		const obj = { data: parsedBook, modified: false }
		mockFindOne.mockResolvedValue(parsedBook as unknown as BookDocument)
		await expect(helper.findOneWithProjection()).resolves.toEqual(obj)
		expect(mockFindOne).toHaveBeenCalledWith({
			asin: asin,
			$or: [{ region: { $exists: false } }, { region: options.region }]
		})
	})
	test('findOneWithProjection returns null if it is not a Book', async () => {
		const obj = { data: null, modified: false }
		mockFindOne.mockResolvedValueOnce(null)
		await expect(helper.findOneWithProjection()).resolves.toEqual(obj)
		expect(mockFindOne).toHaveBeenCalledWith({
			asin: asin,
			$or: [{ region: { $exists: false } }, { region: options.region }]
		})
	})
	test('setData', () => {
		const bookData = parsedBook
		helper.setData(bookData)
		expect(helper.bookData).toBe(bookData)
	})
	test('createOrUpdate finds one to update', async () => {
		const obj = { data: parsedBook, modified: true }
		// Every read returns the _id-carrying row: the projections parse
		// to parsedBook, and the raw reads expose _id to the write.
		mockFindOne.mockResolvedValue(bookWithoutProjection)
		helper.setData(parsedBook)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
	})
	test('createOrUpdate finds identical update data', async () => {
		const obj = { data: parsedBook, modified: false }
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValue(parsedBook as unknown as BookDocument) // T0 projection
		mockIsEqualData.mockReturnValue(true)
		helper.setData(parsedBook)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
		// The conditional marker-unset targets the compared row by _id:
		// a region-less sibling row is never unset by a region-scoped
		// equality comparison.
		expect(mockUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).toHaveBeenCalledWith(
			{ _id: bookWithoutProjection._id, ratingsBackfillSkip: { $exists: true } },
			{ $unset: { ratingsBackfillSkip: '' } }
		)
	})
	test('keeps stored metadata when an API refresh supplies only defaults for missing fields', async () => {
		const partial = { ...parsedBook, isbn: '', runtimeLengthMin: 0 }
		const defaults = ['isbn', 'runtimeLengthMin'] as const
		helper.setData(partial, defaults)
		mockIsEqualData.mockImplementationOnce((stored, incoming) => Bun.deepEquals(stored, incoming))
		await expect(helper.createOrUpdate()).resolves.toEqual({ data: parsedBook, modified: false })
		expect(mockNativeUpdateOne).not.toHaveBeenCalled()

		helper.setData({ ...partial, title: 'Revised title' }, defaults)
		await helper.createOrUpdate()
		const fields = mockNativeUpdateOne.mock.calls[0][1][0].$set
		expect(fields.title).toEqual({ $literal: 'Revised title' })
		expect(fields).not.toHaveProperty('isbn')
		expect(fields).not.toHaveProperty('runtimeLengthMin')
	})
	test('createOrUpdate needs to create', async () => {
		const obj = { data: parsedBook, modified: true }
		mockFindOne.mockResolvedValueOnce(null)
		mockFindOne.mockResolvedValue(bookWithoutProjection)
		helper.setData(parsedBook)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
	})
	test('createOrUpdate difference in genres', async () => {
		const obj = { data: parsedBook, modified: true }
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValueOnce(bookWithoutProjection) // fresh read in update() (raw, _id for createdAt)
			.mockResolvedValue(parsedBook as unknown as BookDocument) // post-update read
		helper.setData(parsedBook)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
	})
	test('createOrUpdate empty incoming genres keep stored row', async () => {
		// No genre gate: the effective write retains stored genres, so the
		// projection is unchanged and no update is performed.
		const obj = { data: parsedBook, modified: false }
		mockIsEqualData.mockReturnValue(true)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValue(parsedBook as unknown as BookDocument) // T0 projection
		helper.setData(parsedBookWithoutGenres)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
	})
	test('createOrUpdate preserves stored genres when the incoming book has none', async () => {
		// Regression (JSON-only refreshes): a stored book with
		// genres is re-fetched as a genre-less product (no category
		// ladders, no HTML scrape). The stored genres must be preserved
		// so the remaining changed fields persist through the genre
		// safeguard — previously the WHOLE update was rejected, freezing
		// title/ratings while the scheduler marked the row checked and
		// re-hit the same rejection every pass.
		const incoming = { ...parsedBookWithoutGenres, summary: '' }
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValueOnce(bookWithoutProjection) // fresh read in update() (raw, _id for createdAt)
			.mockResolvedValue(parsedBook as unknown as BookDocument) // post-update read
		helper.setData(incoming)
		const result = await helper.createOrUpdate()
		expect(result).toEqual({ data: parsedBook, modified: true })
		// Evidence-only write: the changed field (summary) rides along, but
		// the empty incoming genres carry no genre evidence, so genres is
		// ABSENT from the $set — MongoDB leaves the stored ladder untouched
		// and a concurrent refresh is never restored from a stale snapshot.
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		const update = mockNativeUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }[]
		expect(update[0].$set.summary).toEqual({ $literal: '' })
		expect(update[0].$set).not.toHaveProperty('genres')
		// The stored genres survive the write: the post-update read returns
		// the row with its stored ladder intact.
		expect(result.data?.genres).toEqual(parsedBook.genres)
	})
	test('createOrUpdate does not clobber concurrent genres on a genre-less update', async () => {
		// Concurrent-refresh regression: the stored row carries genres A,
		// the incoming book is genre-less (a JSON-only refresh),
		// and a concurrent genre refresh stores genres B on the row
		// BEFORE update() re-reads it (the fresh read the effective
		// write is rebuilt against), so the write carries the fresh
		// genres B, never a stale stored copy.
		const genresB = [{ type: 'genre', asin: '9876543210', name: 'Mystery' }]
		const refreshed = {
			...bookWithoutProjection,
			genres: genresB
		} as BookDocument
		const incoming = { ...parsedBookWithoutGenres, summary: '' }
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValueOnce(refreshed as unknown as BookDocument) // fresh read in update() (raw, _id for createdAt)
			.mockResolvedValue(refreshed) // post-update read
		helper.setData(incoming)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(true)
		// The final read sees the concurrently refreshed genres.
		expect(result.data).toEqual({ ...parsedBook, genres: genresB })
		// Evidence-only write: the empty incoming genres carry no genre
		// evidence, so genres is ABSENT from the $set — the concurrently
		// refreshed row's genres B are never clobbered by a stale snapshot
		// and the stored value survives the write.
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		const update = mockNativeUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }[]
		expect(update[0].$set.summary).toEqual({ $literal: '' })
		expect(update[0].$set).not.toHaveProperty('genres')
		expect(result.data?.genres).toEqual(genresB)
	})
	test('createOrUpdate identical book without genres', async () => {
		// No genre gate: identical projections short-circuit to no update.
		const obj = { data: parsedBookWithoutGenres, modified: false }
		mockIsEqualData.mockReturnValue(true)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutGenresWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValue(parsedBookWithoutGenres as unknown as BookDocument) // T0 projection
		helper.setData(parsedBookWithoutGenres)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
	})
	test('createOrUpdate empty incoming genres list does not clobber stored genres in the write', async () => {
		// Incoming `genres: []` is not genre evidence, and the ratings
		// change means the equality short-circuit fails (the comparator is
		// mocked false, as in the genre-difference test). The update must
		// proceed with an evidence-only $set: the incoming defined fields
		// ride along, genres is absent, and the stored genres survive
		// untouched.
		const incoming = { ...parsedBookWithoutGenres, genres: [], ratings: { ...ratings } }
		// The ratings-bearing write is a pipeline: the incoming ratings ride
		// as a `$mergeObjects` merge, and the empty `genres` carries no
		// evidence, so `genres` is absent from the $set.
		const { genres: _noEvidenceGenres, ...incomingWithoutGenres } = incoming
		void _noEvidenceGenres
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValue(bookWithoutProjection) // update() read + post-update
		helper.setData(incoming)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(true)
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		expect(mockNativeUpdateOne).toHaveBeenCalledWith(
			{ asin, $or: [{ region: { $exists: false } }, { region: options.region }] },
			expectedRatingsPipeline(incomingWithoutGenres)
		)
		// genres is absent from the $set, so the stored ladder survives.
		const update = mockNativeUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }[]
		expect(update[0].$set).not.toHaveProperty('genres')
		expect(result.data?.genres).toEqual(parsedBook.genres)
	})
	test('createOrUpdate short-circuits when incoming has no genre evidence and everything else matches', async () => {
		// Stored row has genres, incoming is identical except the genre-less
		// fetch carries no genre evidence: the effective write keeps the
		// stored genres and equals the stored row, so modified: false.
		const incoming = { ...parsedBookWithoutGenres, genres: [] }
		const obj = { data: parsedBook, modified: false }
		mockIsEqualData.mockReturnValue(true)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValue(parsedBook as unknown as BookDocument) // T0 projection
		helper.setData(incoming)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
		expect(mockIsEqualData).toHaveBeenCalledTimes(1)
		expect(mockIsEqualData).toHaveBeenCalledWith(
			parsedBook,
			{ ...incoming, genres: parsedBook.genres }
		)
	})
	test('createOrUpdate short-circuits when both sides carry an empty genre list', async () => {
		// `genres: []` is not genre evidence on either side: an identical
		// genre-less observation compares equal once the empty lists are
		// normalized away, so it stays in the short-circuit (modified:
		// false) instead of a redundant $set on every fetch.
		const incoming = { ...parsedBookWithoutGenres, genres: [] }
		const stored: BookDocument = {
			...bookWithoutProjection,
			genres: []
		}
		// The short-circuit returns the stored projection as-is, which
		// keeps its `genres: []` key.
		const obj = { data: { ...parsedBookWithoutGenres, genres: [] }, modified: false }
		mockIsEqualData.mockReturnValue(true)
		mockFindOne.mockResolvedValue(stored as unknown as BookDocument)
		helper.setData(incoming)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
		expect(mockIsEqualData).toHaveBeenCalledTimes(1)
		// The stored `genres: []` key survives on both comparison copies:
		// the row keeps the key and the effective write retains it.
		expect(mockIsEqualData).toHaveBeenCalledWith(
			{ ...parsedBookWithoutGenres, genres: [] },
			{ ...parsedBookWithoutGenres, genres: [] }
		)
	})
	test('createOrUpdate updates when neither side has genres', async () => {
		// Genre-less legacy rows must still accept other fields (ratings):
		// with no stored genres there is nothing the update could nuke.
		const obj = { data: parsedBookWithoutGenres, modified: true }
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(parsedBookWithoutGenres as unknown as BookDocument)
			.mockResolvedValue(bookWithoutGenresWithoutProjection) // raw reads + post-update
		helper.setData(parsedBookWithoutGenres)
		await expect(helper.createOrUpdate()).resolves.toEqual(obj)
		// The ratings-bearing write is the pipeline merge through the
		// native collection (not a plain $set).
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
	})
	test('update', async () => {
		const obj = { data: parsedBook, modified: true }
		helper.setData(parsedBook)
		// The raw read must carry `_id` (the write derives `createdAt` from
		// the row's ObjectId timestamp) and feeds the post-update read.
		mockFindOne.mockResolvedValue(bookWithoutProjection)
		await expect(helper.update()).resolves.toEqual(obj)
		// Evidence-only write: the incoming book's own fields ride as
		// `$literal` values, and the ratings block rides as a `$mergeObjects`
		// merge — a concurrent Goodreads change is never clobbered by a
		// whole-object rewrite. The pipeline lands on the NATIVE collection
		// only — the papr model's `updateOne` (which would mangle the
		// pipeline array) must not see it.
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		expect(mockNativeUpdateOne).toHaveBeenCalledWith(
			{ asin: asin, $or: [{ region: { $exists: false } }, { region: options.region }] },
			expectedRatingsPipeline(parsedBook)
		)
	})
	test('update keeps stored Goodreads when the incoming ratings block omits it', async () => {
		// Legacy-row regression: the stored document carries a Goodreads
		// value the fresh fetch's ratings block does not have. The ratings
		// write is a `$mergeObjects` merge over the stored `ratings` object,
		// so the stored Goodreads is left untouched by the write.
		const storedGoodreads = { value: 4.2, numRatings: 4210 }
		const storedRatings = { ...ratings, goodreads: storedGoodreads }
		// A LEGACY row: a non-URL `image` makes it fail the full `ApiBookSchema`
		// parse, so the old merge-from-stored branch (stored=null) would have
		// dropped the Goodreads on the whole-object rewrite. Proven below.
		const storedDoc = {
			...bookWithoutProjection,
			image: 'legacy-not-a-url',
			ratings: storedRatings
		} as unknown as BookDocument
		expect(ApiBookSchema.safeParse(storedDoc).success).toBe(false)
		const incoming = { ...parsedBook, ratings: { ...ratings } }
		mockFindOne.mockResolvedValueOnce(storedDoc)
		mockFindOne.mockResolvedValue(parsedBook as unknown as BookDocument)
		helper.setData(incoming)
		const result = await helper.update()
		expect(result.modified).toBe(true)
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		const update = mockNativeUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }[]
		// The `ratings` object is rewritten only by the merge: no
		// `ratings.goodreads` sub-field is carried by the merge, so the
		// stored Goodreads survives.
		expect(update[0].$set).toHaveProperty('ratings')
		const ratingsMerge = update[0].$set.ratings as unknown as Record<string, unknown>
		const mergeObjects = ratingsMerge.$mergeObjects as unknown as Record<string, unknown>[]
		expect(mergeObjects).toHaveLength(2)
		expect(mergeObjects[1]).not.toHaveProperty('goodreads')
		expect(mergeObjects[1]).not.toHaveProperty('ratings.goodreads')
		// The observed rating fields land in the merge, `$literal`-wrapped
		// (plain catalog data, never an aggregation expression).
		expect(mergeObjects[1]).toEqual({
			$literal: expect.objectContaining({
				value: ratings.value,
				numRatings: ratings.numRatings
			})
		})
	})
	test('createOrUpdate tags-only change persists the effective write', async () => {
		// A tags-only change is a real update even when genres are unchanged:
		// the evidence-only write $sets the incoming values (new tags and
		// every other incoming field) and targets the compared row by _id.
		const stored = parsedBook as unknown as Record<string, unknown>
		const newTags = [{ tagId: 't1', name: 'Witty', type: 'mood' as const }]
		const incoming = { ...parsedBook, tags: newTags }
		// The ratings-bearing write is a pipeline: the incoming ratings ride
		// as a `$mergeObjects` merge, and the non-empty genres ARE evidence,
		// so they ride along as a real (literal) key.
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValueOnce(bookWithoutProjection) // fresh read in update() (raw, _id for createdAt)
			.mockResolvedValue(stored as unknown as BookDocument) // post-update read
		helper.setData(incoming as typeof parsedBook)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(true)
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		expect(mockNativeUpdateOne).toHaveBeenCalledWith(
			{ asin, $or: [{ region: { $exists: false } }, { region: options.region }] },
			expectedRatingsPipeline(incoming)
		)
	})
	test('createOrUpdate empty incoming genres keep stored genres in the write', async () => {
		// Genres retention: an empty incoming genres array is no genre
		// evidence, so it is ABSENT from the evidence-only $set and the
		// stored ladder is never nuked; a title change still triggers the
		// write.
		const stored = parsedBook as unknown as Record<string, unknown>
		const incoming = { ...parsedBook, title: 'New Title', genres: [] }
		// The empty `genres` carries no evidence (omitted from the $set);
		// the ratings block rides as a `$mergeObjects` merge.
		const { genres: _noEvidenceGenres, ...incomingWithoutGenres } = incoming
		void _noEvidenceGenres
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValueOnce(bookWithoutProjection) // fresh read in update() (raw, _id for createdAt)
			.mockResolvedValue(stored as unknown as BookDocument) // post-update read
		helper.setData(incoming as typeof parsedBook)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(true)
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		expect(mockNativeUpdateOne).toHaveBeenCalledWith(
			{ asin, $or: [{ region: { $exists: false } }, { region: options.region }] },
			expectedRatingsPipeline(incomingWithoutGenres)
		)
		const update = mockNativeUpdateOne.mock.calls[0][1] as { $set: Record<string, unknown> }[]
		expect(update[0].$set).not.toHaveProperty('genres')
		// The stored genres survive the write (post-update read).
		expect(result.data?.genres).toEqual(parsedBook.genres)
	})

	test('update keeps a concurrent refresh: stale T0 snapshot does not restore', async () => {
		// Interleaving: createOrUpdate reads T0 (no tags), a concurrent
		// refresh commits T1 (adds tags) before update() runs. The write
		// must be built against the fresh T1 read, so T1's tags survive
		// and only the incoming title changes.
		const newTags = [{ tagId: 't2', name: 'Feel-Good', type: 'mood' as const }]
		const t1 = {
			...parsedBook,
			title: 'Changed Title',
			tags: newTags
		} as unknown as Record<string, unknown>
		const incoming = { ...parsedBook, title: 'Changed Title' }
		mockIsEqualData.mockReturnValue(false)
		mockFindOne
			.mockResolvedValueOnce(bookWithoutProjection) // raw row read (projection + _id)
			.mockResolvedValueOnce({ ...bookWithoutProjection, tags: newTags }) // T1 read in update()
			.mockResolvedValue(t1 as unknown as BookDocument) // post-update read
		helper.setData(incoming as typeof parsedBook)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(true)
		expect(result.data?.tags).toEqual(newTags)
		// Evidence-only write: the incoming book's own values ride as
		// `$literal` values (title change and every other incoming field);
		// T1's tags are not restored from the stale snapshot — they survive
		// untouched.
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		expect(mockNativeUpdateOne).toHaveBeenCalledWith(
			{ asin, $or: [{ region: { $exists: false } }, { region: options.region }] },
			expectedRatingsPipeline(incoming)
		)
	})
	test('createOrUpdate with stored empty genres is a no-op update', async () => {
		// A stored `genres: []` is a real key the database retains, so the
		// effective write must keep it: the write equals the stored row and
		// createOrUpdate short-circuits. If the projection dropped the key,
		// the deep comparison below fails and an update is issued.
		const sortedJson = (value: unknown): string =>
			JSON.stringify(value, Object.keys(value as object).sort())
		// The raw row carries `_id`: the equal path's conditional
		// marker-unset targets the compared row by it.
		const stored = {
			...bookWithoutProjection,
			genres: []
		} as unknown as Record<string, unknown>
		const incoming = { ...parsedBook, genres: [] }
		mockIsEqualData.mockImplementation((a: unknown, b: unknown) => sortedJson(a) === sortedJson(b))
		mockFindOne.mockResolvedValue(stored as unknown as BookDocument)
		helper.setData(incoming as typeof parsedBook)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(false)
		// The equal path issues exactly one read (the raw row); the
		// short-circuit never proceeds to an update read.
		expect(mockFindOne).toHaveBeenCalledTimes(1)
		// The equal fast path only issues the conditional ratingsBackfillSkip
		// $unset (a no-op write when no marker exists) — no $set, no $currentDate.
		expect(mockUpdateOne).toHaveBeenCalledTimes(1)
		const update = mockUpdateOne.mock.calls[0][1] as Record<string, unknown>
		expect(update).not.toHaveProperty('$set')
		expect(update).not.toHaveProperty('$currentDate')
		expect(update.$unset).toEqual({ ratingsBackfillSkip: '' })
	})
	test('createOrUpdate routes a malformed-ratings row to update() even when the incoming book omits ratings', async () => {
		// Regression: a stored row whose `ratings` is a malformed parent
		// (null/scalar/array) fails `ApiBookSchema`, so the sanitized
		// projection strips `ratings`. An incoming book that omits `ratings`
		// and otherwise matches would then hit the equality fast path and
		// return `modified: false` WITHOUT calling `update()` — leaving the
		// malformed `ratings` value in MongoDB, failing projection on every
		// subsequent read. The malformed-ratings case must bypass the fast
		// path so `update()` rewrites the row.
		const stored = {
			...bookWithoutProjection,
			ratings: null
		} as unknown as BookDocument
		mockIsEqualData.mockReturnValue(true)
		mockFindOne
			.mockResolvedValueOnce(stored) // raw row read (projection + _id)
			.mockResolvedValueOnce(stored) // fresh read in update()
			.mockResolvedValue(bookWithoutProjection as unknown as BookDocument) // post-update read
		// The incoming book OMITS ratings (the regression case): a genre-less
		// refresh with no rating data. An explicit `undefined` is treated as
		// absent by `buildEvidenceOnlyWrite`.
		helper.setData({ ...parsedBookWithoutGenres, ratings: undefined })
		const result = await helper.createOrUpdate()
		// The fast path was bypassed: update() ran and reported a write.
		expect(result.modified).toBe(true)
		// The no-incoming-ratings branch clears the malformed parent with a
		// CONDITIONAL `$$REMOVE` (a plain $set would leave it in place; an
		// unconditional $unset would nuke a concurrently repaired value),
		// sent through the native collection.
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		const [filter, update] = mockNativeUpdateOne.mock.calls[0] as [unknown, unknown]
		expect(Array.isArray(update)).toBe(true)
		// The repair targets the exact row this read resolved (by `_id`),
		// not the asin+region identity: a region-less sibling is never
		// written when the exact row was concurrently deleted.
		expect(filter).toEqual({ _id: bookWithoutProjection._id })
		const pipeline = update as Record<string, unknown>[]
		const setStage = pipeline.find((stage) => '$set' in stage) as { $set: Record<string, unknown> }
		// The removal is conditional on the LIVE field: a valid object
		// survives, everything else is removed. The fallback must be the
		// BARE `$$REMOVE` variable — a `$literal` wrapper would store the
		// string "$$REMOVE" in the row instead of removing the field.
		expect(setStage.$set.ratings).toEqual({
			$cond: [
				{ $eq: [{ $type: '$ratings' }, 'object'] },
				'$ratings',
				'$$REMOVE'
			]
		})
		// `$$NOW` computes the timestamp: `$currentDate` is not a pipeline
		// stage, so no standalone $currentDate stage may appear. The value
		// must be the BARE `$$NOW` variable — `$date` takes a date string +
		// format, not an expression, so wrapping `$$NOW` in `$date` is
		// invalid in a pipeline `$set`.
		expect(setStage.$set.updatedAt).toEqual('$$NOW')
		expect(pipeline.some((stage) => '$currentDate' in stage)).toBe(false)
		// The backfill-skip marker is cleared unconditionally (it is an
		// internal marker, safe to always remove on an accepted write).
		expect(pipeline.some((stage) => '$unset' in stage && stage.$unset.includes('ratingsBackfillSkip'))).toBe(
			true
		)
		expect(
			pipeline.some((stage) => '$unset' in stage && stage.$unset.includes('ratings'))
		).toBe(false)
	})
	test('createOrUpdate repairs a malformed-ratings row with the pipeline merge when the incoming book carries ratings', async () => {
		// Symmetric case: the incoming book DOES carry ratings, so the
		// pipeline MERGE repairs the malformed parent (tolerating a
		// non-object ratings parent via $cond). The malformed case must
		// still bypass the equality fast path so this write is reached.
		const stored = {
			...bookWithoutProjection,
			ratings: 'not-an-object'
		} as unknown as BookDocument
		mockIsEqualData.mockReturnValue(true)
		mockFindOne
			.mockResolvedValueOnce(stored) // raw row read (projection + _id)
			.mockResolvedValueOnce(stored) // fresh read in update()
			.mockResolvedValue(bookWithoutProjection as unknown as BookDocument) // post-update read
		helper.setData(parsedBook)
		const result = await helper.createOrUpdate()
		expect(result.modified).toBe(true)
		// The ratings-bearing write is the pipeline merge through the
		// native collection (not a plain $set).
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
		const update = mockNativeUpdateOne.mock.calls[0][1] as unknown
		expect(Array.isArray(update)).toBe(true)
		const pipeline = update as Record<string, unknown>[]
		const setStage = pipeline.find((stage) => '$set' in stage)
		expect(setStage).toBeDefined()
		const setStageDoc = setStage as { $set: Record<string, unknown> }
		expect(setStageDoc.$set.ratings).toHaveProperty('$mergeObjects')
	})
	test('update treats a concurrent deletion of the repaired row as no-success', async () => {
		// The repair write filters by the exact row's `_id`. If the row was
		// deleted between the read and the write, `matchedCount` is 0: a
		// concurrent deletion, not a successful repair (the write must not
		// report `modified: true` on a row that no longer exists).
		const stored = {
			...bookWithoutProjection,
			ratings: null
		} as unknown as BookDocument
		mockFindOne.mockResolvedValue(stored)
		mockNativeUpdateOne.mockResolvedValueOnce({
			acknowledged: true,
			matchedCount: 0,
			modifiedCount: 0,
			upsertedCount: 0,
			upsertedId: null
		})
		helper.setData({ ...parsedBookWithoutGenres, ratings: undefined })
		const result = await helper.update()
		expect(result.modified).toBe(false)
		// The row is gone: the result is the stored row minus the malformed
		// `ratings` (the last known projection), not a fresh read.
		expect(result.data).toEqual({ ...parsedBook, ratings: undefined })
		expect(mockNativeUpdateOne).toHaveBeenCalledTimes(1)
		expect(mockUpdateOne).not.toHaveBeenCalled()
	})
})

describe('PaprAudibleBookHelper should catch error when', () => {
	test('create', async () => {
		mockInsertOne.mockRejectedValue(new Error('error'))
		helper.setData(parsedBook)
		await expect(helper.create()).rejects.toThrow(
			`An error occurred while creating book ${asin} in the DB`
		)
	})
	test('delete', async () => {
		mockDeleteOne.mockRejectedValue(new Error('error'))
		await expect(helper.delete()).rejects.toThrow(
			`An error occurred while deleting book ${asin} in the DB`
		)
	})
	test('update did not find existing', async () => {
		mockFindOne.mockResolvedValueOnce(null)
		helper.setData(parsedBook)
		await expect(helper.update()).rejects.toThrow(
			`An error occurred while updating book ${asin} in the DB`
		)
	})
	test('update', async () => {
		// The ratings-bearing write is the pipeline merge through the
		// native collection: its rejection is what `update()` surfaces.
		mockNativeUpdateOne.mockRejectedValue(new Error('error'))
		helper.setData(parsedBook)
		await expect(helper.update()).rejects.toThrow(
			`An error occurred while updating book ${asin} in the DB`
		)
	})
})

describe('PaprAudibleBookHelper should log error when', () => {
	test('create logs error on BookModel.insertOne failure', async () => {
		const mockLogger = createMockLogger()
		const helperWithLogger = new PaprAudibleBookHelper(
			asin,
			options,
			mockLogger as unknown as FastifyBaseLogger
		)
		helperWithLogger.setData(parsedBook)
		mockInsertOne.mockRejectedValue(new Error('DB error'))
		await expect(helperWithLogger.create()).rejects.toThrow(
			`An error occurred while creating book ${asin} in the DB`
		)
		expect(mockLogger.error).toHaveBeenCalledWith('DB error')
	})

	test('delete logs error on BookModel.deleteOne failure', async () => {
		const mockLogger = createMockLogger()
		const helperWithLogger = new PaprAudibleBookHelper(
			asin,
			options,
			mockLogger as unknown as FastifyBaseLogger
		)
		mockDeleteOne.mockRejectedValue(new Error('DB error'))
		await expect(helperWithLogger.delete()).rejects.toThrow(
			`An error occurred while deleting book ${asin} in the DB`
		)
		expect(mockLogger.error).toHaveBeenCalledWith('DB error')
	})

	test('update logs error when BookModel.findOne returns null (not found)', async () => {
		const mockLogger = createMockLogger()
		const helperWithLogger = new PaprAudibleBookHelper(
			asin,
			options,
			mockLogger as unknown as FastifyBaseLogger
		)
		helperWithLogger.setData(parsedBook)
		mockFindOne.mockResolvedValueOnce(null)
		await expect(helperWithLogger.update()).rejects.toThrow(
			`An error occurred while updating book ${asin} in the DB`
		)
		expect(mockLogger.error).toHaveBeenCalledWith(`Book ${asin} not found in the DB for update`)
	})

	test('update logs error on BookModel.updateOne failure', async () => {
		const mockLogger = createMockLogger()
		const helperWithLogger = new PaprAudibleBookHelper(
			asin,
			options,
			mockLogger as unknown as FastifyBaseLogger
		)
		helperWithLogger.setData(parsedBook)
		mockFindOne.mockResolvedValueOnce(bookWithoutProjection)
		// The ratings-bearing write is the pipeline merge through the
		// native collection: its rejection is what `update()` surfaces.
		mockNativeUpdateOne.mockRejectedValue(new Error('DB error'))
		await expect(helperWithLogger.update()).rejects.toThrow(
			`An error occurred while updating book ${asin} in the DB`
		)
		expect(mockLogger.error).toHaveBeenCalledWith('DB error')
	})
})

describe('PaprAudibleBookHelper should log info when', () => {
	test('createOrUpdate logs NoticeUpdateAsin when update=1, data differs, and genres non-empty', async () => {
		const mockLogger = createMockLogger()
		const helperWithLogger = new PaprAudibleBookHelper(
			asin,
			options,
			mockLogger as unknown as FastifyBaseLogger
		)

		mockIsEqualData.mockReturnValue(false)

		mockFindOne
			.mockResolvedValueOnce(parsedBook as unknown as BookDocument)
			.mockResolvedValueOnce(bookWithoutProjection)
			.mockResolvedValue(parsedBook as unknown as BookDocument)

		helperWithLogger.setData(parsedBook)

		const result = await helperWithLogger.createOrUpdate()

		expect(mockLogger.info).toHaveBeenCalledWith(`Updating book ASIN ${asin}`)
		expect(result.modified).toBe(true)
	})
})

afterAll(() => {
	mock.restore()
})
