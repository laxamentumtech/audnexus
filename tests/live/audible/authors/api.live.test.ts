import { describe, expect, test } from 'bun:test'

import ApiHelper from '#helpers/authors/audible/ApiHelper'

const live = process.env.RUN_LIVE_TESTS === 'true' ? describe : describe.skip

live('Audible contributors API', () => {
	test('returns localized author metadata and named tags', async () => {
		const author = await new ApiHelper('B00G0WYW92', 'us').process()
		expect(author.asin).toBe('B00G0WYW92')
		expect(author.name).toBe('Andy Weir')
		expect(author.description).toBeTruthy()
		expect(author.image).toStartWith('https://')
		expect(author.tags?.some(({ name }) => name.length > 0)).toBe(true)
	}, 30000)

	test('rejects a real book ASIN as a type mismatch, not a missing author', async () => {
		await expect(new ApiHelper('B08G9PRS1K', 'us').process()).rejects.toMatchObject({
			name: 'ContentTypeMismatchError',
			statusCode: 400,
			details: { asin: 'B08G9PRS1K', requestedType: 'author', actualType: 'book' }
		})
	}, 30000)
})
