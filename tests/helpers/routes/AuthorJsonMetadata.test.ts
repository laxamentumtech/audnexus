import type { FastifyRedis } from '@fastify/redis'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import Fastify from 'fastify'

import { registerApiErrorHandler } from '#config/errorHandler'
import AuthorModel, { type AuthorDocument } from '#config/models/Author'
import { resetPerformanceConfig, setPerformanceConfig } from '#config/performance'
import authorShow from '#config/routes/authors/show'
import pooledAxios from '#helpers/utils/connectionPool'
import UpdateScheduler from '#helpers/utils/UpdateScheduler'
import { authorWithoutProjection, parsedAuthor } from '#tests/datasets/helpers/authors'
import { createMockLogger } from '#tests/setup/mockLogger'
import { createTestPerformanceConfig } from '#tests/setup/performanceConfig'

const asin = parsedAuthor.asin
const catalog = `https://api.audible.com/1.0/catalog/contributors/${asin}?locale=en-US&response_groups=tags`
const path = `/authors/${asin}`
const authorPage = `https://www.audible.com/author/${asin}?ipRedirectOverride=true&overrideBaseCountry=true`
const similar = [{ asin: 'B00G0WYW92', name: 'Andy Weir' }]
const similarPage = `<div class="bc-col-responsive bc-pub-max-width-large bc-col-3 bc-col-offset-0">
<a href="/author/Andy-Weir/B00G0WYW92" class="bc-link bc-color-link"><h3>Andy Weir</h3></a>
<a href="/pd/Story/B00B5HZGUG" class="bc-link bc-color-link"><h3>A book</h3></a></div>`
const tags = [{ tagId: 'legacy-topic', name: 'Science', type: 'topic' as const }]
const rawPartialAuthor = {
	contributor_id: asin,
	name: 'Updated Author',
	bio: '',
	profile_image_url: {},
	tags: []
}

let stored: AuthorDocument | null
let cache: string | null

beforeEach(() => {
	stored = { ...authorWithoutProjection, aliases: ['Prior pen name'], tags }
	cache = null
	setPerformanceConfig(createTestPerformanceConfig({ JITTER_MS: { min: 0, max: 0 } }))
	spyOn(AuthorModel, 'findOne').mockImplementation(async () => stored)
	spyOn(AuthorModel, 'insertOne').mockImplementation(async (doc) => {
		stored = {
			...doc,
			_id: authorWithoutProjection._id,
			createdAt: new Date(),
			updatedAt: new Date()
		}
		return stored
	})
	spyOn(AuthorModel, 'updateOne').mockImplementation(async (_filter, update) => {
		if (stored) Object.assign(stored, update.$set, { updatedAt: new Date() })
		return {
			acknowledged: true,
			matchedCount: 1,
			modifiedCount: 1,
			upsertedCount: 0,
			upsertedId: null
		}
	})
})

afterEach(() => {
	mock.restore()
	resetPerformanceConfig()
})

async function request(url: string) {
	const app = Fastify()
	app.decorate('redis', {
		async get(key: string) {
			return key === `us-author-${asin}` ? cache : null
		},
		async set(key: string, value: string) {
			if (key === `us-author-${asin}`) cache = value
		}
	} as unknown as FastifyRedis)
	registerApiErrorHandler(app)
	await app.register(authorShow)
	try {
		return await app.inject(url)
	} finally {
		await app.close()
	}
}

function upstream(page?: string) {
	return spyOn(pooledAxios, 'get').mockImplementation(async (url) => {
		if (url === catalog) return { status: 200, data: { contributor: rawPartialAuthor } }
		if (url === authorPage && page !== undefined) return { status: 200, data: page }
		throw { response: { status: 404 } }
	})
}

describe('Audnexus author metadata', () => {
	test('loads and saves similar authors on the first lookup only', async () => {
		stored = null
		const get = upstream(similarPage)
		const response = await request(path)
		expect(response.statusCode).toBe(200)
		expect(response.json()).toEqual({
			asin,
			description: '',
			genres: [],
			image: '',
			name: 'Updated Author',
			region: 'us',
			similar
		})
		expect(cache).toBe(response.body)
		expect((await request(path)).json().similar).toEqual(similar)
		cache = null
		expect((await request(`${path}?includeSimilar=1`)).json().similar).toEqual(similar)
		expect(get.mock.calls.map(([url]) => url)).toEqual([catalog, authorPage])
	})

	test('includeSimilar=0 skips the page on first lookup', async () => {
		stored = null
		const get = upstream(similarPage)
		const response = await request(`${path}?includeSimilar=0`)
		expect(response.json().similar).toEqual([])
		expect(get.mock.calls.map(([url]) => url)).toEqual([catalog])
	})

	test('update=1 preserves legacy fields even with no incoming genres and caches the new name', async () => {
		cache = JSON.stringify(parsedAuthor)
		const get = upstream()
		const response = await request(`${path}?update=1`)
		expect(response.statusCode).toBe(200)
		expect(response.json()).toEqual({ ...parsedAuthor, tags, name: 'Updated Author' })
		expect(stored?.aliases).toEqual(['Prior pen name'])
		expect(cache).toBe(response.body)
		expect(get.mock.calls.map(([url]) => url)).toEqual([catalog])
	})

	test('serves a saved list even on an explicit metadata refresh', async () => {
		const get = upstream(similarPage)
		const refreshed = await request(`${path}?includeSimilar=1&update=1`)
		expect(refreshed.json().similar).toEqual(parsedAuthor.similar)
		expect(refreshed.json().name).toBe('Updated Author')
		expect(get.mock.calls.map(([url]) => url)).toEqual([catalog])
	})

	test.each([undefined, '<main>No similar authors</main>'])(
		'keeps the JSON profile when the first page has no usable list (%s)',
		async (page) => {
			stored = null
			const get = upstream(page)
			const response = await request(`${path}?includeSimilar=1`)
			expect(response.statusCode).toBe(200)
			expect(response.json().similar).toEqual([])
			expect((await request(path)).json().name).toBe('Updated Author')
			expect(get.mock.calls.map(([url]) => url)).toEqual([catalog, authorPage])
		}
	)

	test('fills a cached missing list on request without refreshing the author', async () => {
		const updatedAt = new Date()
		stored = { ...stored!, similar: [], updatedAt }
		cache = JSON.stringify({ ...parsedAuthor, similar: [] })
		const originalCollection = AuthorModel.collection
		const updateOne = mock(async (_filter, update) => {
			Object.assign(stored!, update.$set)
			return { modifiedCount: 1 }
		})
		Object.assign(AuthorModel, { collection: { updateOne } })
		try {
			const get = upstream(similarPage)
			expect((await request(path)).json().similar).toEqual([])
			expect(get).not.toHaveBeenCalled()
			const response = await request(`${path}?includeSimilar=1`)
			expect(response.json().similar).toEqual(similar)
			expect(stored.similar).toEqual(similar)
			expect(stored.updatedAt).toEqual(updatedAt)
			expect(updateOne.mock.calls[0][1]).toEqual({ $set: { similar } })
			expect((await request(`${path}?includeSimilar=1`)).json().similar).toEqual(similar)
			expect(get.mock.calls.map(([url]) => url)).toEqual([authorPage])
		} finally {
			Object.assign(AuthorModel, { collection: originalCollection })
		}
	})

	test('keeps a stored author when a nameless contributor is not a book', async () => {
		const get = spyOn(pooledAxios, 'get')
			.mockResolvedValueOnce({ status: 200, data: { contributor: { contributor_id: asin } } })
			.mockRejectedValue({ response: { status: 404 } })
		const response = await request(`${path}?includeSimilar=1&update=1`)
		expect(response.statusCode).toBe(200)
		expect(response.json()).toEqual({ ...parsedAuthor, tags })
		expect(AuthorModel.updateOne).not.toHaveBeenCalled()
		expect(get.mock.calls.map(([url]) => url)).toEqual([
			catalog,
			`https://api.audible.com/1.0/catalog/products/${asin}?response_groups=product_attrs`
		])
	})

	test.each([{ contributor_id: 'B00G0WYW92', name: 'Another Author' }, { name: 'No ID' }])(
		'does not replace an existing author with a missing or mismatched contributor ID',
		async (contributor) => {
			const get = spyOn(pooledAxios, 'get').mockResolvedValue({
				status: 200,
				data: { contributor }
			})
			const response = await request(`${path}?includeSimilar=1&update=1`)
			expect(response.statusCode).toBe(500)
			expect(stored?.name).toBe(parsedAuthor.name)
			expect(AuthorModel.updateOne).not.toHaveBeenCalled()
			expect(get.mock.calls.map(([url]) => url)).toEqual([catalog])
		}
	)

	test('rejects invalid enrichment flags without fetching', async () => {
		const get = upstream()
		const response = await request(`${path}?includeSimilar=true`)
		expect(response.statusCode).toBe(400)
		expect(get).not.toHaveBeenCalled()
	})

	test('scheduled author refresh uses only JSON even when recommendations are missing', async () => {
		stored = { ...stored!, similar: [] }
		spyOn(AuthorModel, 'find').mockResolvedValueOnce([stored]).mockResolvedValue([])
		const get = upstream(similarPage)
		const outcome = await new UpdateScheduler(null, createMockLogger()).updateAuthors()
		expect(outcome).toEqual({ total: 1, updated: 1, gone: 0, failures: 0, unchanged: 0 })
		expect(stored.similar).toEqual([])
		expect(get.mock.calls.map(([url]) => url)).toEqual([catalog])
	})

	test('does not postpone a scheduled refresh when product identification fails', async () => {
		spyOn(AuthorModel, 'find').mockResolvedValueOnce([stored!]).mockResolvedValue([])
		spyOn(pooledAxios, 'get')
			.mockResolvedValueOnce({ status: 200, data: { contributor_id: asin } })
			.mockResolvedValueOnce({ status: 503, data: {} })
		const outcome = await new UpdateScheduler(null, createMockLogger()).updateAuthors()
		expect(outcome).toEqual({ total: 1, updated: 0, gone: 0, failures: 1, unchanged: 0 })
		expect(AuthorModel.updateOne).not.toHaveBeenCalled()
	})
})
