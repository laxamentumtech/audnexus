import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'

import type { AudibleChapter } from '#config/types'
import ChapterHelper from '#helpers/books/audible/ChapterHelper'
import pooledAxios from '#helpers/utils/connectionPool'
import { apiChapters, parsedChapters } from '#tests/datasets/helpers/chapters'

const asin = 'B079LRSMNN'
const endpoint = '/1.0/content/B079LRSMNN/metadata?response_groups=chapter_info&quality=High'
const markets = [
	['au', 'com.au', 'Chapter'],
	['ca', 'ca', 'Chapter'],
	['de', 'de', 'Kapitel'],
	['es', 'es', 'Capítulo'],
	['fr', 'fr', 'Chapitre'],
	['in', 'in', 'Chapter'],
	['it', 'it', 'Capitolo'],
	['jp', 'co.jp', '章'],
	['us', 'com', 'Chapter'],
	['uk', 'co.uk', 'Chapter']
]

afterEach(() => {
	mock.restore()
})

describe('unsigned Audible chapter metadata', () => {
	test.each(markets)(
		'fetches unsigned from %s and normalizes localized titles',
		async (region, tld, name) => {
			const get = spyOn(pooledAxios, 'get').mockResolvedValue({ status: 200, data: apiChapters })
			const helper = new ChapterHelper(asin, region)
			await expect(helper.process('MultiPartBook')).resolves.toEqual({
				...parsedChapters,
				region,
				chapters: parsedChapters.chapters.map((chapter) => ({
					...chapter,
					title: chapter.title.replace(/^Chapter (?=\d+$)/, `${name} `)
				}))
			})
			expect(get).toHaveBeenCalledTimes(1)
			expect(get).toHaveBeenCalledWith(`https://api.audible.${tld}${endpoint}`, {})
			expect(helper.chapterTitleCleanup('Chapter_3')).toBe(`${name} 3`)
		}
	)

	test('keeps the full US chapter response and its timings', async () => {
		const get = spyOn(pooledAxios, 'get').mockResolvedValue({ status: 200, data: apiChapters })
		await expect(new ChapterHelper(asin, 'us').process('SinglePartBook')).resolves.toEqual(
			parsedChapters
		)
		expect(get).toHaveBeenCalledWith(`https://api.audible.com${endpoint}`, {})
	})

	test('upstream 403 keeps the regional error without another request', async () => {
		const get = spyOn(pooledAxios, 'get').mockRejectedValue({ response: { status: 403 } })
		await expect(new ChapterHelper(asin, 'us').process()).rejects.toMatchObject({
			statusCode: 404,
			details: { code: 'REGION_UNAVAILABLE' }
		})
		expect(get).toHaveBeenCalledTimes(1)
	})

	test('rejects non-book content before fetching', async () => {
		const get = spyOn(pooledAxios, 'get')
		await expect(new ChapterHelper(asin, 'us').process('Podcast')).rejects.toMatchObject({
			statusCode: 400,
			details: { asin, requestedType: 'book', actualType: 'Podcast' }
		})
		expect(get).not.toHaveBeenCalled()
	})

	test('distinguishes missing metadata from an invalid chapter payload', async () => {
		const helper = new ChapterHelper(asin, 'us')
		await expect(helper.parseResponse({} as AudibleChapter)).rejects.toMatchObject({
			statusCode: 404,
			details: { code: 'REGION_UNAVAILABLE' }
		})
		const broken = structuredClone(apiChapters)
		Reflect.deleteProperty(broken.content_metadata.chapter_info, 'chapters')
		await expect(helper.parseResponse(broken)).rejects.toThrow("Required key 'chapters'")
	})
})
