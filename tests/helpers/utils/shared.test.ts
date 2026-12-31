import { beforeAll, describe, expect, test } from 'bun:test'

import SharedHelper from '#helpers/utils/shared'
import {
	bookWithoutProjection,
	bookWithoutProjectionUpdatedNow,
	changedParsedBook,
	parsedBook
} from '#tests/datasets/helpers/books'
let helper: SharedHelper
beforeAll(() => {
	helper = new SharedHelper()
})

describe('SharedHelper should', () => {
	test('build a URL', () => {
		const baseDomain = 'https://api.audible'
		const baseUrl = '1.0/catalog/products'
		const params =
			'response_groups=contributors,product_desc,product_extended_attrs,product_attrs,media,rating,series&image_sizes=500,1024'
		const url = helper.buildUrl('123456789', baseDomain, 'com', baseUrl, params)
		expect(url).toBe(
			'https://api.audible.com/1.0/catalog/products/123456789?response_groups=contributors,product_desc,product_extended_attrs,product_attrs,media,rating,series&image_sizes=500,1024'
		)
	})

	test('check data equality', () => {
		expect(helper.isEqualData(parsedBook, parsedBook)).toBe(true)
		expect(helper.isEqualData(changedParsedBook, parsedBook)).toBe(false)
	})

	test('check if recently updated', () => {
		expect(helper.isRecentlyUpdated(bookWithoutProjectionUpdatedNow)).toBe(true)
		expect(helper.isRecentlyUpdated(bookWithoutProjection)).toBe(false)
	})

	test('sortObjectByKeys', () => {
		const obj = {
			b: 1,
			a: 2,
			c: 3
		} as Record<string, unknown>
		expect(helper.sortObjectByKeys(obj)).toEqual({
			a: 2,
			b: 1,
			c: 3
		})
	})
})
