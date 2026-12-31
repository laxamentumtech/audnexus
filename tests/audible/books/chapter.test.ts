import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'

import { ApiChapter } from '#config/types'

mock.module('#helpers/utils/fetchPlus', () => {
	return { default: mock() }
})

import ChapterHelper from '#helpers/books/audible/ChapterHelper'
import { NotFoundError } from '#helpers/errors/ApiErrors'
import * as fetchPlus from '#helpers/utils/fetchPlus'
import {
	chapterResponseB017V4IM1G,
	setupParsedChapter
} from '#tests/datasets/audible/books/chapter'

let asin: string
let helper: ChapterHelper

// Run through known book data to test responses
describe('Audible API', () => {
	describe('When parsing chapter data', () => {
		let response: ApiChapter
		beforeAll(async () => {
			asin = 'B017V4IM1G'
			helper = new ChapterHelper(asin, 'us')
			const parsed = await helper.parseResponse(chapterResponseB017V4IM1G)
			if (!parsed) throw new Error('Parsed is undefined')
			response = parsed
		})

		it('returned the correct data', () => {
			expect(response).toEqual(setupParsedChapter(chapterResponseB017V4IM1G, asin))
		})
	})

	describe("When fetching a broken ASIN's chapters", () => {
		let error: NotFoundError
		beforeAll(async () => {
			asin = 'B0036I54I6'
			helper = new ChapterHelper(asin, 'us')
			spyOn(fetchPlus, 'default').mockImplementation(() => Promise.reject({ status: 404 }))
			const fetched = await helper.fetchChapter()
			try {
				await helper.parseResponse(fetched)
				fail('Expected NotFoundError to be thrown')
			} catch (e) {
				error = e as NotFoundError
			}
		}, 10000)

		it('throws NotFoundError with correct properties', () => {
			expect(error).toBeInstanceOf(NotFoundError)
			expect(error.statusCode).toBe(404)
			expect(error.details?.code).toBe('REGION_UNAVAILABLE')
			expect(error.message).toContain('Item not available in region')
		})
	})
})

afterAll(() => {
	mock.restore()
})
