import { describe, expect, test } from 'bun:test'

import ChapterHelper from '#helpers/books/audible/ChapterHelper'

const live = process.env.RUN_LIVE_TESTS === 'true' ? describe : describe.skip

live('Unsigned Audible chapter metadata', () => {
	test.each([
		['B08G9PRS1K', 'us'],
		['B00B5HZGUG', 'us'],
		['B0DFHJFZQH', 'de']
	])('returns chapter timings for %s in %s', async (asin, region) => {
		const book = await new ChapterHelper(asin, region).process()
		expect(book?.asin).toBe(asin)
		expect(book?.region).toBe(region)
		expect(book?.runtimeLengthMs ?? 0).toBeGreaterThan(0)
		expect(book?.chapters[0]?.startOffsetMs).toBe(0)
		expect(
			book?.chapters.some((chapter) => chapter.startOffsetMs > 0 && chapter.lengthMs > 0)
		).toBe(true)
	})
})
