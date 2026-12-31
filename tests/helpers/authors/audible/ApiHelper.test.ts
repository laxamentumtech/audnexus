import { afterEach, expect, mock, spyOn, test } from 'bun:test'

import ApiHelper from '#helpers/authors/audible/ApiHelper'
import pooledAxios from '#helpers/utils/connectionPool'
import { authorParsedB00G0WYW92, mockHtmlB00G0WYW92 } from '#tests/datasets/audible/authors/scrape'

const asin = 'B00G0WYW92'
const contributor = {
	contributor_id: asin,
	name: ' Andy Weir ',
	bio: '<p>Andy wrote a book &amp; stories.</p>',
	profile_image_url: 'https://images.example.org/andy.jpg',
	tags: [
		{ id: '123', display_text: 'Space', type: 'world_tree-model_assigned' },
		{ id: '123', display_text: 'Duplicate label', type: 'theme' },
		{ id: '456', display_text: 'Science', type: 'community' },
		{ id: '789', type: 'theme' }
	]
}

const markets = [
	['au', 'com.au', 'en-AU'],
	['ca', 'ca', 'en-CA'],
	['de', 'de', 'de-DE'],
	['es', 'es', 'es-ES'],
	['fr', 'fr', 'fr-FR'],
	['in', 'in', 'en-IN'],
	['it', 'it', 'it-IT'],
	['jp', 'co.jp', 'ja-JP'],
	['us', 'com', 'en-US'],
	['uk', 'co.uk', 'en-GB']
]

afterEach(() => {
	mock.restore()
})

test.each(markets)('reads author JSON from the %s catalog locale', async (region, tld, locale) => {
	const get = spyOn(pooledAxios, 'get').mockResolvedValue({ status: 200, data: contributor })
	const author = await new ApiHelper(asin, region).process()
	expect(author).toEqual({
		asin,
		region,
		name: 'Andy Weir',
		description: 'Andy wrote a book & stories.',
		image: 'https://images.example.org/andy.jpg',
		tags: [
			{ tagId: '123', name: 'Space', type: 'topic' },
			{ tagId: '456', name: 'Science', type: 'other' }
		]
	})
	expect(get).toHaveBeenCalledTimes(1)
	expect(get).toHaveBeenCalledWith(
		`https://api.audible.${tld}/1.0/catalog/contributors/${asin}?locale=${locale}&response_groups=tags`,
		{}
	)
})

test('explicit enrichment parses only the real page list', async () => {
	spyOn(pooledAxios, 'get')
		.mockResolvedValueOnce({ status: 200, data: contributor })
		.mockResolvedValueOnce({ status: 200, data: mockHtmlB00G0WYW92 })

	const profile = await new ApiHelper(asin, 'us').process(true)
	expect(profile.description).toBe('Andy wrote a book & stories.')
	expect(profile.similar).toEqual(authorParsedB00G0WYW92.similar)
})

test.each([false, true])(
	'uses JSON to distinguish a missing author from a book (%s)',
	async (book) => {
		const get = spyOn(pooledAxios, 'get')
			.mockRejectedValueOnce({ response: { status: 404 } })
			.mockImplementation(async () => {
				if (book)
					return {
						status: 200,
						data: { product: { asin, content_delivery_type: 'SinglePartBook' } }
					}
				throw { response: { status: 404 } }
			})
		const error = book
			? { statusCode: 400, details: { requestedType: 'author', actualType: 'book' } }
			: { statusCode: 404, details: { code: 'REGION_UNAVAILABLE' } }
		await expect(new ApiHelper(asin, 'us').process(true)).rejects.toMatchObject(error)
		expect(get.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
			'api.audible.com',
			'api.audible.com'
		])
	}
)
