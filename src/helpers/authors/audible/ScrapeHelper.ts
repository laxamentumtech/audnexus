import { load } from 'cheerio'
import type { FastifyBaseLogger } from 'fastify'

import { type ApiAuthorOnBook, ApiAuthorOnBookSchema } from '#config/types'
import fetch from '#helpers/utils/fetchPlus'
import SharedHelper from '#helpers/utils/shared'
import { regions } from '#static/regions'

/** Optional source for Audible's "Listeners also enjoy" list. */
class ScrapeHelper {
	private readonly url: string

	constructor(asin: string, region: string) {
		this.url = new SharedHelper().buildUrl(
			asin,
			'https://www.audible',
			regions[region].tld,
			'author',
			'ipRedirectOverride=true&overrideBaseCountry=true'
		)
	}

	static async fetchList(asin: string, region: string, logger?: FastifyBaseLogger) {
		try {
			return await new ScrapeHelper(asin, region).process()
		} catch {
			logger?.warn(`Similar authors unavailable for ${asin} in region ${region}`)
			return []
		}
	}

	private async process(): Promise<ApiAuthorOnBook[]> {
		const { data } = await fetch(this.url)
		if (typeof data !== 'string') return []

		const dom = load(data)
		const items = dom(
			'div.bc-col-responsive.bc-pub-max-width-large.bc-col-3.bc-col-offset-0'
		).children('a.bc-link.bc-color-link')
		const similar: ApiAuthorOnBook[] = []
		for (const item of items) {
			const asin = item.attribs.href?.match(/\/author\/(?:[^/?#]+\/)?([^/?#]+)(?:[/?#]|$)/)?.[1]
			if (!asin) continue
			const parsed = ApiAuthorOnBookSchema.safeParse({
				asin,
				name: dom(item).find('h3').text().trim()
			})
			if (parsed.success) similar.push(parsed.data)
		}
		return similar.sort((a, b) => a.name.localeCompare(b.name))
	}
}

export default ScrapeHelper
