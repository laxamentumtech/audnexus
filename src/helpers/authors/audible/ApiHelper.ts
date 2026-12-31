import type { FastifyBaseLogger } from 'fastify'
import { htmlToText } from 'html-to-text'
import { z } from 'zod'

import { type ApiAuthorProfile, AsinSchema, NameSchema } from '#config/types'
import ScrapeHelper from '#helpers/authors/audible/ScrapeHelper'
import { mapAudibleTags } from '#helpers/books/audible/metadataMapping'
import { fetchStatus } from '#helpers/books/audible/responseGroups'
import { ContentTypeMismatchError, NotFoundError } from '#helpers/errors/ApiErrors'
import cleanupDescription from '#helpers/utils/cleanupDescription'
import fetch from '#helpers/utils/fetchPlus'
import { UpstreamGoneError } from '#helpers/utils/upstreamGone'
import {
	ErrorMessageContentTypeMismatch,
	ErrorMessageHTTPFetch,
	ErrorMessageParse,
	ErrorMessageRegion
} from '#static/messages'
import { regions } from '#static/regions'

const ContributorSchema = z.object({
	contributor_id: AsinSchema,
	name: z.unknown().optional(),
	bio: z.unknown().optional(),
	profile_image_url: z.unknown().optional(),
	tags: z.unknown().optional()
})
const ContributorResponseSchema = z.union([
	z.object({ contributor: ContributorSchema }).transform(({ contributor }) => contributor),
	ContributorSchema
])
const ProfileImageSchema = z.url({ protocol: /^https?$/ })

class ApiHelper {
	private readonly domain: string
	private readonly requestUrl: string

	constructor(
		private readonly asin: string,
		private readonly region: string,
		private readonly logger?: FastifyBaseLogger
	) {
		const { tld, locale } = regions[region]
		this.domain = `https://api.audible.${tld}`
		this.requestUrl = `${this.domain}/1.0/catalog/contributors/${asin}?locale=${locale}&response_groups=tags`
	}

	private unavailable(): NotFoundError {
		return new NotFoundError(ErrorMessageRegion(this.asin, this.region), {
			asin: this.asin,
			code: 'REGION_UNAVAILABLE'
		})
	}

	private httpFetchError(error: unknown, source: string): Error {
		return new Error(ErrorMessageHTTPFetch(this.asin, fetchStatus(error), source), { cause: error })
	}

	/** A contributor 404 or nameless 200 stub cannot distinguish a book ASIN from a missing author. */
	private async isBook(): Promise<boolean> {
		let data: unknown
		try {
			data = (
				await fetch(
					`${this.domain}/1.0/catalog/products/${this.asin}?response_groups=product_attrs`
				)
			).data
		} catch (error) {
			if (error instanceof UpstreamGoneError) throw error
			if (fetchStatus(error) === 404) return false
			throw this.httpFetchError(error, 'Audible product API')
		}
		const product = (
			data as { product?: { asin?: string; content_delivery_type?: string } } | undefined
		)?.product
		if (!product) return false
		const productAsin = product.asin ?? this.asin
		return (
			productAsin === this.asin &&
			(product.content_delivery_type === 'MultiPartBook' ||
				product.content_delivery_type === 'SinglePartBook')
		)
	}

	private async rejectUnavailable(): Promise<never> {
		if (await this.isBook()) {
			throw new ContentTypeMismatchError(
				ErrorMessageContentTypeMismatch(this.asin, 'book', 'author'),
				{ asin: this.asin, requestedType: 'author', actualType: 'book' }
			)
		}
		throw this.unavailable()
	}

	private async fetchProfile(): Promise<unknown> {
		try {
			return (await fetch(this.requestUrl)).data
		} catch (error) {
			if (error instanceof UpstreamGoneError) throw error
			if (fetchStatus(error) === 404) return this.rejectUnavailable()
			throw this.httpFetchError(error, 'Audible contributor API')
		}
	}

	async process(includeSimilar = false): Promise<ApiAuthorProfile> {
		const parsed = ContributorResponseSchema.safeParse(await this.fetchProfile())
		if (!parsed.success || parsed.data.contributor_id !== this.asin) {
			throw new Error(ErrorMessageParse(this.asin, 'Audible contributor API'))
		}
		const { name: rawName, bio, profile_image_url, tags: rawTags } = parsed.data
		const name = NameSchema.safeParse(typeof rawName === 'string' ? rawName.trim() : rawName)
		if (!name.success) return this.rejectUnavailable()
		const description =
			typeof bio === 'string' ? cleanupDescription(htmlToText(bio, { wordwrap: false })).trim() : ''
		const image = ProfileImageSchema.safeParse(profile_image_url)
		const tags = mapAudibleTags(rawTags)
		const profile: ApiAuthorProfile = {
			asin: this.asin,
			name: name.data,
			region: this.region,
			...(description && { description }),
			...(image.success && { image: image.data }),
			...(tags?.length && { tags })
		}
		if (includeSimilar) {
			const similar = await ScrapeHelper.fetchList(this.asin, this.region, this.logger)
			if (similar.length) profile.similar = similar
		}
		return profile
	}
}

export default ApiHelper
