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
	test('ordinary cold requests only use JSON and cache the new author', async () => {
		stored = null
		const get = upstream()
		const response = await request(path)
		expect(response.statusCode).toBe(200)
		expect(response.json()).toEqual({ asin, region: 'us', name: 'Updated Author' })
		expect(cache).toBe(response.body)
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

	test('ignores enrichment on stored reads and recent refreshes, but fetches on a stale opt-in', async () => {
		const get = upstream(similarPage)
		const read = await request(`${path}?includeSimilar=1`)
		expect(read.json().similar).toEqual(parsedAuthor.similar)
		expect(get).not.toHaveBeenCalled()
		const refreshed = await request(`${path}?includeSimilar=1&update=1`)
		expect(refreshed.json().similar).toEqual(similar)
		expect(get.mock.calls.map(([url]) => url)).toEqual([catalog, authorPage])
		const recent = await request(`${path}?includeSimilar=1&update=1`)
		expect(recent.json().similar).toEqual(similar)
		expect(get).toHaveBeenCalledTimes(2)
	})

	test.each([undefined, '<main>No similar authors</main>'])(
		'preserves the last list when the page is unavailable (%s)',
		async (page) => {
			const get = upstream(page)
			const response = await request(`${path}?includeSimilar=1&update=1`)
			expect(response.statusCode).toBe(200)
			expect(response.json().similar).toEqual(parsedAuthor.similar)
			expect(response.json().name).toBe('Updated Author')
			expect(get.mock.calls.map(([url]) => url)).toEqual([catalog, authorPage])
		}
	)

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

	test.each([false, true])(
		'scheduled refresh requests similar authors only when configured (%s)',
		async (includeSimilar) => {
			if (includeSimilar) {
				setPerformanceConfig(
					createTestPerformanceConfig({
						SCHEDULER_AUTHOR_INCLUDE_SIMILAR: true,
						JITTER_MS: { min: 0, max: 0 }
					})
				)
			}
			spyOn(AuthorModel, 'find').mockResolvedValueOnce([stored!]).mockResolvedValue([])
			const get = upstream(similarPage)
			const outcome = await new UpdateScheduler(null, createMockLogger()).updateAuthors()
			expect(outcome).toEqual({ total: 1, updated: 1, gone: 0, failures: 0, unchanged: 0 })
			expect(stored?.similar).toEqual(includeSimilar ? similar : parsedAuthor.similar)
			expect(get.mock.calls.map(([url]) => url)).toEqual(
				includeSimilar ? [catalog, authorPage] : [catalog]
			)
		}
	)
})
