import { FastifyRedis } from '@fastify/redis'

import { ApiAuthorProfile, ApiQueryString } from '#config/types'
import ScrapeHelper from '#helpers/authors/audible/ScrapeHelper'
import PaprAudibleAuthorHelper from '#helpers/database/papr/audible/PaprAudibleAuthorHelper'
import GenericShowHelper, { ShowHelperOptions } from '#helpers/routes/GenericShowHelper'

export default class AuthorShowHelper extends GenericShowHelper {
	constructor(
		asin: string,
		options: ApiQueryString,
		redis: FastifyRedis | null,
		showOptions: ShowHelperOptions = {}
	) {
		super(asin, options, redis, 'author', showOptions)
	}

	override async handler(): Promise<ApiAuthorProfile> {
		const profile = (await super.handler()) as ApiAuthorProfile
		// A cold fetch already tried the page before inserting the profile.
		if (
			this.includeSimilar !== 'missing' ||
			profile.similar?.length ||
			(this.fetchedFreshData && !this.originalData)
		) {
			return profile
		}

		const similar = await ScrapeHelper.fetchList(this.asin, this.options.region, this.logger)
		if (!similar.length) return profile
		const papr = this.paprHelper as PaprAudibleAuthorHelper
		const enriched = await papr.fillMissingSimilar(similar)
		if (!enriched) return profile
		await this.redisHelper.setOne(enriched).catch(() => undefined)
		return enriched
	}

	/**
	 * Search for an author in the database by name
	 */
	async getAuthorsByName() {
		// Assert this.paprHelper is PaprAudibleAuthorHelper
		const paprHelper = this.paprHelper as PaprAudibleAuthorHelper
		return (await paprHelper.findByName()).data
	}
}
