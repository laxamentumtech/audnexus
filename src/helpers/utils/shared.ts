import lodash from 'lodash'

import { getPerformanceConfig } from '#config/performance'
import { PaprDocument } from '#config/typing/papr'

class SharedHelper {
	/**
	 * Creates URL to use in fetchBook
	 * @param {string} ASIN The Audible ID to base the URL on
	 * @param {string} baseDomain The base domain to use for the FQDN
	 * @param {string} regionTLD The TLD of the region to use (without the dot)
	 * @param {string} baseUrl The base path to use for the URL
	 * @param {string} params Additional parameters to add to the URL
	 * @returns {string} full url to fetch.
	 */
	buildUrl(
		ASIN: string,
		baseDomain: string,
		regionTLD: string,
		baseUrl: string,
		params?: string
	): string {
		const FQDN = `${baseDomain}.${regionTLD}`
		const argArr = [FQDN, baseUrl, ASIN]
		const reqUrl = argArr.join('/') + (params ? `?${params}` : '')
		return reqUrl
	}

	/**
	 * Checks whether the input data are identical
	 * @param {unknown} original
	 * @param {unknown} updated
	 * @returns {boolean}
	 */
	isEqualData(original: unknown, updated: unknown): boolean {
		if (lodash.isEqual(original, updated)) {
			return true
		}
		return false
	}

	/**
	 * Checks if the object was updated in the threshold period (default 7 days)
	 * @param obj object to check
	 * @returns {boolean} true if updated in the threshold period, false otherwise
	 */
	isRecentlyUpdated(obj: PaprDocument): boolean {
		const threshold = getPerformanceConfig().UPDATE_THRESHOLD_DAYS
		const now = new Date()
		const lastUpdated = new Date(obj.updatedAt)
		const diff = now.getTime() - lastUpdated.getTime()
		const diffDays = diff / (1000 * 3600 * 24)
		if (diffDays < threshold) {
			return true
		}
		return false
	}

	/**
	 * Combine the given array of string parameters into a single string.
	 * @param {string[]} params the array of string parameters to combine
	 * @returns {string} the combined string
	 */
	getParamString(params: string[]): string {
		return params.slice(0, -1).join(',') + '&' + params.slice(-1)
	}

	/**
	 * Sort an objects keys alphabetically.
	 * @param {object} data the object to sort
	 * @returns the sorted object
	 */
	sortObjectByKeys(data: object) {
		const obj = data as Record<string, unknown>
		return Object.keys(data)
			.sort((a, b) => a.localeCompare(b))
			.reduce((r, k) => Object.assign(r, { [k]: obj[k] }), {})
	}
}

export default SharedHelper
