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

test.each([
	[404, 'SinglePartBook', 400],
	[200, 'MultiPartBook', 400],
	[200, 'PodcastParent', 404],
	[404, null, 404]
])('contributor %s with product %s returns %s', async (status, type, statusCode) => {
	const get = spyOn(pooledAxios, 'get')
	if (status === 404) get.mockRejectedValueOnce({ response: { status } })
	else get.mockResolvedValueOnce({ status, data: { contributor: { contributor_id: asin } } })
	if (type)
		get.mockResolvedValueOnce({
			status: 200,
			data: { product: { asin, content_delivery_type: type } }
		})
	else get.mockRejectedValueOnce({ response: { status: 404 } })
	const details =
		statusCode === 400
			? { requestedType: 'author', actualType: 'book' }
			: { code: 'REGION_UNAVAILABLE' }
	await expect(new ApiHelper(asin, 'us').process(true)).rejects.toMatchObject({
		details,
		statusCode
	})
	expect(get.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
		'api.audible.com',
		'api.audible.com'
	])
	expect(new URL(get.mock.calls[1][0]).searchParams.get('response_groups')).toBe('product_attrs')
})

test.each([429, 503])('a failed product lookup (%s) is not a missing author', async (status) => {
	const failure = { status, data: {} }
	spyOn(pooledAxios, 'get')
		.mockRejectedValueOnce({ response: { status: 404 } })
		.mockResolvedValueOnce(failure)
	await expect(new ApiHelper(asin, 'us').process()).rejects.toMatchObject({
		cause: failure,
		message: expect.stringContaining('Audible product API')
	})
})

test('treats a missing product asin as the requested asin', async () => {
	const get = spyOn(pooledAxios, 'get')
		.mockResolvedValueOnce({ status: 200, data: { contributor: { contributor_id: asin } } })
		.mockResolvedValueOnce({
			status: 200,
			data: { product: { content_delivery_type: 'MultiPartBook' } }
		})
	await expect(new ApiHelper(asin, 'us').process()).rejects.toMatchObject({
		statusCode: 400,
		details: { requestedType: 'author', actualType: 'book' }
	})
	expect(get).toHaveBeenCalledTimes(2)
})

test('rejects a mismatched contributor id without a product lookup', async () => {
	const get = spyOn(pooledAxios, 'get').mockResolvedValue({
		status: 200,
		data: { contributor: { contributor_id: 'B000000000' } }
	})
	await expect(new ApiHelper(asin, 'us').process()).rejects.toThrow(
		`An error occurred while parsing Audible contributor API. ASIN: ${asin}`
	)
	expect(get).toHaveBeenCalledTimes(1)
})
