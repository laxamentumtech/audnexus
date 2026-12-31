import { afterEach, expect, mock, spyOn, test } from 'bun:test'

import ApiHelper from '#helpers/books/audible/ApiHelper'
import { buildEffectiveWrite, buildEvidenceOnlyWrite } from '#helpers/database/bookWriteProjection'
import pooledAxios from '#helpers/utils/connectionPool'
import { apiResponse, parsedBook } from '#tests/datasets/helpers/books'

const asin = 'B079LRSMNN'

afterEach(() => {
	mock.restore()
})

test('uses prefetched JSON and its receipt time without an upstream call', async () => {
	const get = spyOn(pooledAxios, 'get')
	const receivedAt = new Date('2026-11-14T12:00:00Z')
	const api = new ApiHelper(asin, 'us', undefined, true)
	const body = structuredClone(apiResponse)
	const book = await api.process({
		product: body.product,
		responseGroups: body.response_groups,
		receivedAt
	})

	expect(book.title).toBe(parsedBook.title)
	expect(get).not.toHaveBeenCalled()
	const observation = api.getHistoryObservation()
	expect(observation?.observedAt).toEqual(receivedAt)
	expect(observation?.htmlReceivedAt).toBeUndefined()
	expect(observation?.fields.find((field) => field.field === 'genres')?.source).toBe('audible_api')
})

test.each([[undefined], [[]]])(
	'refreshes without book HTML when category ladders are %j',
	async (category_ladders) => {
		const body = structuredClone(apiResponse)
		body.product = {
			...body.product,
			category_ladders: category_ladders === undefined ? undefined : [],
			title: 'New edition title',
			merchandising_summary: undefined,
			publisher_summary: undefined,
			isbn: undefined,
			narrators: undefined,
			runtime_length_min: undefined,
			thesaurus_subject_keywords: undefined,
			rating: undefined,
			tags: undefined
		}
		const get = spyOn(pooledAxios, 'get').mockResolvedValue({ status: 200, data: body })
		const api = new ApiHelper(asin, 'us', undefined, true)
		const book = await api.process()

		expect(get).toHaveBeenCalledTimes(1)
		expect(get.mock.calls[0][0]).toStartWith(
			`https://api.audible.com/1.0/catalog/products/${asin}?`
		)
		expect(book.genres).toEqual([])
		expect(
			api.getHistoryObservation()?.fields.find(({ field }) => field === 'genres')
		).toBeUndefined()

		const stored = {
			...parsedBook,
			literatureType: 'fiction',
			tags: [{ tagId: 'tag', name: 'Topic', type: 'topic' as const }]
		}
		const merged = buildEffectiveWrite(stored, book, {}, api.defaultedFields).book
		for (const field of [
			'genres',
			'description',
			'summary',
			'isbn',
			'narrators',
			'runtimeLengthMin',
			'literatureType',
			'tags',
			'rating',
			'ratings'
		] as const) {
			expect(merged[field]).toEqual(stored[field])
		}
		expect(merged.title).toBe('New edition title')
		const update = buildEvidenceOnlyWrite(book, api.defaultedFields)
		expect(update).not.toHaveProperty('description')
		expect(update).not.toHaveProperty('genres')
		expect(update.title).toBe('New edition title')
	}
)
