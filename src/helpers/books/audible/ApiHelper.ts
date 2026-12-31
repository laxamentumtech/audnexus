import * as cheerio from 'cheerio'
import type { FastifyBaseLogger } from 'fastify'
import { htmlToText } from 'html-to-text'

import type { BookObservation } from '#config/bookHistory'
import {
	ApiAuthorOnBook,
	ApiBook,
	ApiBookSchema,
	ApiGenre,
	ApiGenreSchema,
	ApiNarratorOnBook,
	ApiRatingDistribution,
	ApiRatings,
	ApiSeries,
	ApiSeriesSchema,
	AudibleCategory,
	AudibleCategorySchema,
	AudibleProduct,
	AudibleProductSchema,
	AudibleSeries,
	AudibleSeriesSchema,
	baseShape,
	FallbackAudibleProduct,
	fallbackShape
} from '#config/types'
import type { PrefetchedApiProduct } from '#helpers/books/audible/ApiBatchHelper'
import { buildProductQuery, REQUESTED_IMAGE_SIZES } from '#helpers/books/audible/apiParams'
import {
	buildArtworkReferences,
	buildFieldObservations,
	composeObservation,
	isLiteratureTypeJustified,
	RawProduct,
	seriesEvidence
} from '#helpers/books/audible/BookObservation'
import literatureTypeFromProduct from '#helpers/books/audible/literatureType'
import { mapAudibleTags, parseGoodreadsRating } from '#helpers/books/audible/metadataMapping'
import { fetchStatus, fetchWithTagsFallback } from '#helpers/books/audible/responseGroups'
import type { BookDefaultedField } from '#helpers/database/bookWriteProjection'
import { ContentTypeMismatchError, NotFoundError } from '#helpers/errors/ApiErrors'
import cleanupDescription from '#helpers/utils/cleanupDescription'
import fetch from '#helpers/utils/fetchPlus'
import SharedHelper from '#helpers/utils/shared'
import {
	ErrorMessageContentTypeMismatch,
	ErrorMessageHTTPFetch,
	ErrorMessageNoData,
	ErrorMessageParse,
	ErrorMessageProductDelisted,
	ErrorMessageRegion,
	ErrorMessageRequiredKey
} from '#static/messages'
import { regions } from '#static/regions'

/** Known product_state values that indicate a delisted/unavailable product. */
const DELISTED_STATES: readonly string[] = ['NOT_AVAILABLE_FOR_PURCHASE']

/** The image renditions requested from the product API (`image_sizes`);
 * canonical value lives in apiParams.ts, re-exported for importers that
 * take it from here. */
export { REQUESTED_IMAGE_SIZES } from '#helpers/books/audible/apiParams'

interface HistoryEvidence {
	apiReceivedAt: Date
	responseGroups: string[]
	requestedRenditions: string[]
	captured: {
		product: RawProduct
		contentType: string | undefined
		ladders: AudibleCategory[][]
		thesaurusKeywords: string[] | undefined
		copyrightYear: number | undefined
		apiGenres: ApiGenre[]
	}
}

class ApiHelper {
	asin: string
	categories: AudibleCategory[][] | undefined
	audibleResponse: AudibleProduct['product'] | FallbackAudibleProduct | undefined
	region: string
	requestUrl: string
	private captureHistory: boolean
	private apiReceivedAt: Date | undefined
	private historyEvidence: HistoryEvidence | undefined
	private htmlGenres: ApiGenre[] | undefined
	private htmlReceivedAt: Date | undefined
	private observation: BookObservation | undefined
	private finalData: ApiBook | undefined
	logger?: FastifyBaseLogger
	constructor(
		asin: string,
		region: string,
		logger?: FastifyBaseLogger,
		captureHistory: boolean = false
	) {
		this.asin = asin
		this.region = region
		this.logger = logger
		this.captureHistory = captureHistory
		const helper = new SharedHelper()
		const baseDomain = 'https://api.audible'
		const regionTLD = regions[region].tld
		const baseUrl = '1.0/catalog/products'
		// The shared builder keeps the single-product and batch endpoints
		// asking for the same groups (tags everywhere, goodreads_ratings US).
		this.requestUrl = helper.buildUrl(
			asin,
			baseDomain,
			regionTLD,
			baseUrl,
			buildProductQuery(region)
		)
	}

	/**
	 * Convert category object to ApiGenre object
	 * @param {AudibleCategory} category category to convert
	 */
	categoryToApiGenre(category: AudibleCategory, type: string): ApiGenre {
		const convertedObject = {
			asin: category.id,
			name: category.name,
			type: type
		}

		// Parse the resulting object to ensure it matches the ApiGenre type
		const parsed = ApiGenreSchema.safeParse(convertedObject)
		// Return the parsed object if it matches the type
		if (parsed.success) return parsed.data
		// Throw an error if it doesn't match the type
		throw new Error(ErrorMessageParse(this.asin, 'ApiHelper'))
	}

	isCategory(category: unknown): category is AudibleCategory {
		return AudibleCategorySchema.safeParse(category).success
	}

	isGenre(genre: unknown): genre is ApiGenre {
		return ApiGenreSchema.safeParse(genre).success
	}

	getCopyrightYear() {
		if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))
		const regex = /(?:©|\(c\)|copyright\b)\s*(\d{4})/iu
		const copyright = this.audibleResponse.copyright
		if (!copyright) return undefined
		const match = regex.exec(copyright)

		// find the lowest year in the string
		if (match) {
			try {
				const years = match[1].split('-').map(Number)
				return Math.min(...years)
			} catch {
				return undefined
			}
		}
	}

	/**
	 * Snapshot the full public genre mapping (parents as `genre`, remaining
	 * categories as `tag`) from an uncopied ladder structure, without
	 * mutating it. Replicates getGenres()+getTags() on a copy: each ladder's
	 * parent is taken by position, names deduplicated, mapping applied.
	 * @param {AudibleCategory[][]} ladders category ladders
	 * @returns {ApiGenre[]} mapped genres and tags
	 */
	snapshotApiGenres(ladders: AudibleCategory[][]): ApiGenre[] {
		const toApiGenres = (categories: AudibleCategory[], type: string): ApiGenre[] =>
			categories
				.map((category) => {
					return this.categoryToApiGenre(category, type)
				})
				.filter(this.isGenre)

		// Parents are the first item of each ladder; tags are the remainder
		const parentNames = ladders.map((ladder) => ladder[0])
		const rawGenres = parentNames.filter(this.isCategory)
		const genres = [...new Map(rawGenres.map((item) => [item.name, item])).values()]
		const rawTags = ladders.map((ladder) => ladder.slice(1)).flat()
		const tags = [...new Map(rawTags.map((item) => [item.name, item])).values()]
		return [...toApiGenres(genres, 'genre'), ...toApiGenres(tags, 'tag')]
	}

	/**
	 * Find the parent categories (genres) of the given category array
	 * @param {AudibleCategory[]} categories array of categories to check
	 * @returns {ApiGenre[]} array of parent categories converted to ApiGenre
	 */
	getGenres(): ApiGenre[] {
		if (!this.categories) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))

		// Genres ARE parent categories
		// First item from each ladder is parent category (genre)
		const rawGenres = this.categories.map((ladder) => ladder.shift()).filter(this.isCategory)
		const genres = [...new Map(rawGenres.map((item) => [item.name, item])).values()]

		// Transform categories to ApiGenres
		// Filter out undefined values
		return genres
			.map((category) => {
				return this.categoryToApiGenre(category, 'genre')
			})
			.filter(this.isGenre)
	}

	/**
	 * Find the sub categories (tags) of the given category array
	 * @param {AudibleCategory[]} categories array of categories to check
	 * @returns {ApiGenre[]} array of sub categories converted to ApiGenre
	 */
	getTags(): ApiGenre[] {
		if (!this.categories) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))

		// Tags are NOT parent categories
		const rawTags = this.categories.flat()
		const tags = [...new Map(rawTags.map((item) => [item.name, item])).values()]

		// Transform categories to ApiGenres
		// Filter out undefined values
		return tags
			.map((category) => {
				return this.categoryToApiGenre(category, 'tag')
			})
			.filter(this.isGenre)
	}

	/**
	 * Transform the raw category data into a usable format
	 */
	getCategories() {
		if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))

		// Set category ladders to class variable
		this.categories = (this.audibleResponse.category_ladders ?? []).map(({ ladder }) => ladder)
	}

	/**
	 * Get the highest resolution image url available,
	 * or return undefined if no image is available
	 */
	getHighResImage() {
		if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))
		if (!this.audibleResponse.product_images) return undefined
		return this.audibleResponse.product_images[1024]
			? this.audibleResponse.product_images[1024].replace('_SL1024_.', '')
			: this.audibleResponse.product_images[500]?.replace('_SL500_.', '') || undefined
	}

	/**
	 * Determine the date to use for the release date.
	 * Either:
	 *
	 * 1. The release date of the product
	 * 2. The issue date of the product
	 *
	 * Future dates are valid and indicate pre-order/upcoming titles; they are
	 * returned as-is so callers can treat them as pre-order metadata.
	 */
	getReleaseDate() {
		if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))
		const releaseDate = this.audibleResponse.release_date
			? new Date(this.audibleResponse.release_date)
			: new Date(this.audibleResponse.issue_date)

		return releaseDate
	}

	/**
	 * Map an upstream star-distribution group to the camelCase shape.
	 */
	private starCounts(
		distribution: NonNullable<AudibleProduct['product']['rating']>['overall_distribution']
	): ApiRatingDistribution {
		return {
			five: distribution.num_five_star_ratings,
			four: distribution.num_four_star_ratings,
			three: distribution.num_three_star_ratings,
			two: distribution.num_two_star_ratings,
			one: distribution.num_one_star_ratings
		}
	}

	/**
	 * Compile the ratings object (counts + star distributions) from the
	 * upstream rating response group. Returns undefined when Audible
	 * did not return a rating block. Audible omits the
	 * performance/story distribution groups for some products; those
	 * sub-distributions are then left absent on the result (matching
	 * ApiRatingsSchema, which marks them optional) instead of throwing.
	 */
	getRatings(): ApiRatings | undefined {
		const rating = this.audibleResponse?.rating
		if (!rating) return undefined
		return {
			value: rating.overall_distribution.display_average_rating.toString(),
			numRatings: rating.overall_distribution.num_ratings,
			numReviews: rating.num_reviews,
			distribution: this.starCounts(rating.overall_distribution),
			...(rating.performance_distribution && {
				performanceDistribution: this.starCounts(rating.performance_distribution)
			}),
			...(rating.story_distribution && {
				storyDistribution: this.starCounts(rating.story_distribution)
			})
		}
	}

	/**
	 * Transform series data into a usable format
	 */
	getSeries(series: AudibleSeries): ApiSeries | undefined {
		// Check if series is valid
		if (!AudibleSeriesSchema.safeParse(series).success) return undefined
		// Rearrange series data into ApiSeries format
		const seriesJson = {
			...(series.asin && {
				asin: series.asin
			}),
			name: series.title,
			...(series.sequence && {
				position: series.sequence
			})
		}
		// Return series if valid
		return ApiSeriesSchema.parse(seriesJson)
	}

	/**
	 * Determine if the series array contains a series, which matches publication_name.
	 * This typically means the series in publication_name is the default series.
	 */
	getSeriesPrimary(allSeries: AudibleSeries[]): ApiSeries | undefined {
		let seriesPrimary = {}
		allSeries.forEach((series: AudibleSeries) => {
			if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))
			// Only return series for MultiPartBook/SinglePartBook, makes linter happy
			if (
				this.audibleResponse.content_delivery_type === 'PodcastParent' ||
				this.audibleResponse.content_delivery_type === 'Unknown'
			) {
				return undefined
			}
			const seriesJson = this.getSeries(series)
			// Check and set primary series
			if (
				this.audibleResponse.publication_name &&
				seriesJson?.name === this.audibleResponse.publication_name
			) {
				seriesPrimary = seriesJson
			}
		})
		// Check if series is valid
		const seriesReturn = ApiSeriesSchema.safeParse(seriesPrimary)
		// Return series if valid, otherwise return undefined
		return seriesReturn.success ? seriesReturn.data : undefined
	}

	/**
	 * Determine which series is NOT the primary series.
	 * This is done by comparing the series name to the publication_name.
	 */
	getSeriesSecondary(allSeries: AudibleSeries[]): ApiSeries | undefined {
		let seriesSecondary = {}
		allSeries.forEach((series: AudibleSeries) => {
			if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))
			// Only return series for MultiPartBook/SinglePartBook, makes linter happy
			if (
				this.audibleResponse.content_delivery_type === 'PodcastParent' ||
				this.audibleResponse.content_delivery_type === 'Unknown'
			) {
				return undefined
			}
			const seriesJson = this.getSeries(series)
			// Check and set secondary series
			if (
				allSeries.length > 1 &&
				seriesJson &&
				seriesJson.name !== this.audibleResponse.publication_name
			) {
				seriesSecondary = seriesJson
			}
		})
		// Check if series is valid
		const seriesReturn = ApiSeriesSchema.safeParse(seriesSecondary)
		// Return series if valid, otherwise return undefined
		return seriesReturn.success ? seriesReturn.data : undefined
	}

	/**
	 * Capture own-key evidence and all exact product_images entries for
	 * history. Called before getFinalData() in every successful parse
	 * branch; category/keyword evidence is collected before getGenres()
	 * mutates the ladders. No second complete product response is cloned —
	 * category ladders are shallow-copied per branch, never the wrapper.
	 */
	private captureHistoryEvidence(jsonResponse: AudibleProduct | undefined): void {
		if (!this.captureHistory || !this.audibleResponse || !this.apiReceivedAt) return
		const product = this.audibleResponse
		const ladders: AudibleCategory[][] = (product.category_ladders ?? []).map(({ ladder }) =>
			ladder.map((c) => ({ ...c }))
		)
		this.historyEvidence = {
			apiReceivedAt: this.apiReceivedAt,
			responseGroups:
				jsonResponse && Array.isArray(jsonResponse.response_groups)
					? jsonResponse.response_groups.filter((g): g is string => typeof g === 'string')
					: [],
			// The constructor always requests exactly these renditions
			requestedRenditions: [...REQUESTED_IMAGE_SIZES],
			captured: {
				product,
				contentType: 'content_delivery_type' in product ? product.content_delivery_type : undefined,
				ladders,
				thesaurusKeywords: product.thesaurus_subject_keywords?.map((k) => String(k)),
				copyrightYear: this.getCopyrightYear(),
				apiGenres: this.snapshotApiGenres(ladders)
			}
		}
	}

	/**
	 * Get the captured history observation for this fetch, or undefined when
	 * collection is disabled or no successful fetch timestamp/evidence
	 * exists. Lazily builds the observation from the final validated book.
	 */
	getHistoryObservation(): BookObservation | undefined {
		if (!this.captureHistory || !this.historyEvidence || this.observation) return this.observation
		if (!this.audibleResponse) return undefined
		const evidence = this.historyEvidence.captured
		const book = this.getFinalData()
		const seriesEvidence1 = seriesEvidence(
			evidence.product,
			evidence.contentType,
			book.seriesPrimary !== undefined
		)
		const fields = buildFieldObservations({
			book,
			product: evidence.product,
			copyrightYear: evidence.copyrightYear,
			apiGenres: this.htmlGenres ?? evidence.apiGenres,
			genreSource: this.htmlGenres ? 'audible_html' : 'audible_api',
			apiTags: book.tags,
			literatureTypeJustified: isLiteratureTypeJustified(
				evidence.ladders.length > 0
					? evidence.ladders.map((ladder) => ({ ladder, root: '' }))
					: undefined,
				evidence.thesaurusKeywords
			),
			seriesKeyPresent: seriesEvidence1.present,
			seriesOutcome: seriesEvidence1.outcome
		})
		this.observation = composeObservation(
			{
				observedAt: this.htmlReceivedAt ?? this.historyEvidence.apiReceivedAt,
				apiReceivedAt: this.historyEvidence.apiReceivedAt,
				...(this.htmlReceivedAt && { htmlReceivedAt: this.htmlReceivedAt }),
				responseGroups: this.historyEvidence.responseGroups,
				requestedRenditions: this.historyEvidence.requestedRenditions
			},
			fields,
			buildArtworkReferences(evidence.product.product_images)
		)
		return this.observation
	}

	/** Public defaults fill cold results, but do not replace stored values on refresh. */
	get defaultedFields(): BookDefaultedField[] | undefined {
		const product = this.audibleResponse
		if (!product) return undefined
		const fields: BookDefaultedField[] = []
		if (product.merchandising_summary === undefined) fields.push('description')
		if (product.publisher_summary === undefined) fields.push('summary')
		if (product.isbn === undefined) fields.push('isbn')
		if (product.narrators === undefined) fields.push('narrators')
		if (product.runtime_length_min === undefined) fields.push('runtimeLengthMin')
		if (!isLiteratureTypeJustified(product.category_ladders, product.thesaurus_subject_keywords)) {
			fields.push('literatureType')
		}
		return fields.length ? fields : undefined
	}

	/**
	 * Compile the final data object.
	 * This is run after all other data has been parsed.
	 */
	getFinalData(): ApiBook {
		// Memoized per fetch: getGenres() shifts category ladders in place,
		// and getHistoryObservation() needs the exact public book the first
		// call produced — re-running the mapping would classify
		// literatureType from already-shifted ladders and drop genres.
		if (this.finalData) return this.finalData
		if (!this.audibleResponse) throw new Error(ErrorMessageNoData(this.asin, 'ApiHelper'))
		// Classify literature type BEFORE getGenres() which mutates category_ladders
		const literatureType = literatureTypeFromProduct(
			this.audibleResponse.category_ladders,
			this.audibleResponse.thesaurus_subject_keywords,
			this.region
		)
		// Get flattened categories
		this.getCategories()
		// Find secondary series if available
		let series1: ApiSeries | undefined
		let series2: ApiSeries | undefined
		// Only return series for MultiPartBook/SinglePartBook, makes linter happy
		if (
			this.audibleResponse.content_delivery_type !== 'PodcastParent' &&
			this.audibleResponse.content_delivery_type !== 'Unknown' &&
			this.audibleResponse.series
		) {
			series1 = this.getSeriesPrimary(this.audibleResponse.series)
			series2 = this.getSeriesSecondary(this.audibleResponse.series)
		}
		const ratings = this.getRatings()
		// Non-genre tags and the US-only Goodreads rating are mapped
		// independently of the category-ladder genres.
		const tags = mapAudibleTags(this.audibleResponse.tags)
		const goodreads = parseGoodreadsRating(this.audibleResponse.goodreads_ratings)
		// Goodreads rides the Audible ratings block; no Audible ratings →
		// no ratings object at all, Goodreads included.
		const ratingsData = ratings ? { ...ratings, ...(goodreads ? { goodreads } : {}) } : undefined
		// Parse final data
		const data = ApiBookSchema.parse({
			asin: this.audibleResponse.asin,
			authors: this.audibleResponse.authors.map((person: ApiAuthorOnBook) => {
				const authorJson: ApiAuthorOnBook = {
					...(person.asin && {
						asin: person.asin
					}),
					name: person.name
				}
				return authorJson
			}),
			copyright: this.getCopyrightYear(),
			description: cleanupDescription(
				htmlToText(this.audibleResponse['merchandising_summary'] ?? '', {
					wordwrap: false
				})
			).trim(),
			formatType: this.audibleResponse.format_type,
			...(this.categories && {
				genres: [...this.getGenres(), ...this.getTags()]
			}),
			image: this.getHighResImage(),
			isAdult: this.audibleResponse.is_adult_product,
			isbn: this.audibleResponse.isbn ?? '',
			language: this.audibleResponse.language,
			literatureType,
			narrators:
				this.audibleResponse.narrators?.map((person: ApiNarratorOnBook) => {
					const narratorJson: ApiNarratorOnBook = {
						...(person.asin && {
							asin: person.asin
						}),
						name: person.name
					}
					return narratorJson
				}) || [],
			publisherName: this.audibleResponse.publisher_name,
			...(this.audibleResponse.rating && {
				rating: this.audibleResponse.rating.overall_distribution.display_average_rating.toString()
			}),
			...(ratingsData && {
				ratings: ratingsData
			}),
			region: this.region,
			releaseDate: this.getReleaseDate(),
			runtimeLengthMin: this.audibleResponse.runtime_length_min ?? 0,
			...(series1 && {
				seriesPrimary: series1,
				...(series2 && {
					seriesSecondary: series2
				})
			}),
			subtitle: this.audibleResponse.subtitle,
			summary: this.audibleResponse.publisher_summary ?? '',
			...(tags !== undefined && { tags }),
			title: this.audibleResponse.title
		})
		this.finalData = data
		return data
	}

	/**
	 * One product fetch. The receipt time is recorded immediately after the
	 * successful response, before any parsing. Collection-only: disabled
	 * paths allocate nothing.
	 */
	private async fetchOnce(url: string): Promise<AudibleProduct> {
		const response = await fetch(url)
		const json: AudibleProduct = response.data
		if (this.captureHistory) this.apiReceivedAt = new Date()
		return json
	}

	private async fetchPageGenres(): Promise<ApiGenre[]> {
		const helper = new SharedHelper()
		const url = helper.buildUrl(this.asin, 'https://www.audible', regions[this.region].tld, 'pd')
		try {
			const response = await fetch(url, { headers: { 'Accept-Encoding': null } })
			const receivedAt = this.captureHistory ? new Date() : undefined
			const dom = cheerio.load(response.data)
			const genres: ApiGenre[] = []
			for (const [path, type] of [
				['tag', 'genre'],
				['cat', 'tag']
			] as const) {
				for (const element of dom(`a[href*="/${path}/"]`)) {
					const link = dom(element)
					const asin = /\d{11}/.exec(link.attr('href') ?? '')?.[0]
					if (!asin) continue
					const name = htmlToText(link.text(), { wordwrap: false }).trim()
					if (!name) continue
					const parsed = ApiGenreSchema.safeParse({ asin, name, type })
					if (parsed.success) genres.push(parsed.data)
				}
			}
			if (genres.length > 0 && receivedAt) this.htmlReceivedAt = receivedAt
			return genres
		} catch (error) {
			this.logger?.debug(
				`[AUDIBLE HTML] Failed to fetch genres for ASIN ${this.asin}: ${error instanceof Error ? error.message : error}`
			)
			return []
		}
	}

	/** Parse the same product shape for a live request or a multi-ASIN result. */
	async process(prefetched?: PrefetchedApiProduct, allowGenreFallback = false): Promise<ApiBook> {
		if (prefetched && this.captureHistory) this.apiReceivedAt = prefetched.receivedAt
		const book = prefetched
			? await this.parseResponse({
					product: prefetched.product,
					response_groups: prefetched.responseGroups
				})
			: await this.parseResponse(await this.fetchBook())
		if (allowGenreFallback && !book.genres?.length) {
			const genres = await this.fetchPageGenres()
			if (genres.length > 0) {
				book.genres = genres
				if (this.captureHistory) this.htmlGenres = genres
			}
		}
		return book
	}

	/**
	 * Fetches Audible API JSON
	 * @param {scraperUrl} requestUrl the full url to fetch.
	 * @returns {Promise<AudibleProduct>} response from Audible API
	 */
	async fetchBook(): Promise<AudibleProduct> {
		try {
			// Audible occasionally rejects the `tags` response group with a
			// 400: fetchWithTagsFallback retries exactly once without that
			// group so the book is still fetchable; the fallback response
			// simply lacks tags.
			return await fetchWithTagsFallback((url) => this.fetchOnce(url), this.requestUrl)
		} catch (error) {
			throw new Error(ErrorMessageHTTPFetch(this.asin, fetchStatus(error), 'Audible API'), {
				cause: error
			})
		}
	}
	/**
	 * Fetches the product_state from the customer_rights response group.
	 * Only called when the initial parse fails to determine the reason.
	 * @returns {Promise<string | undefined>} product_state value, e.g. 'AVAILABLE', 'NOT_AVAILABLE_FOR_PURCHASE'
	 */
	async fetchProductState(): Promise<string | undefined> {
		const helper = new SharedHelper()
		const baseDomain = 'https://api.audible'
		const regionTLD = regions[this.region].tld
		const baseUrl = '1.0/catalog/products'
		const url = helper.buildUrl(
			this.asin,
			baseDomain,
			regionTLD,
			baseUrl,
			'response_groups=customer_rights'
		)
		return fetch(url)
			.then((response) => {
				const json = response.data as { product?: { customer_rights?: { product_state?: string } } }
				return json?.product?.customer_rights?.product_state
			})
			.catch((error) => {
				this.logger?.error(
					`[AUDIBLE API] Failed to fetch product_state for ASIN ${this.asin}: ${error instanceof Error ? error.message : error}`
				)
				return undefined
			})
	}

	/**
	 * Parses fetched Audible API data
	 * @param {AudibleProduct} jsonResponse fetched json response from api.audible.com
	 * @returns {Promise<ApiBook>} relevant data to keep
	 */
	async parseResponse(jsonResponse: AudibleProduct | undefined): Promise<ApiBook> {
		// Base undefined check
		if (!jsonResponse) {
			throw new Error(ErrorMessageParse(this.asin, 'Audible API'))
		}

		const product = jsonResponse.product
		// Audible occasionally omits asin from the product response (e.g. region de,
		// certain content types). Fall back to the requested ASIN so parsing can proceed.
		if (product && !product.asin) {
			product.asin = this.asin
			this.logger?.debug(
				`[AUDIBLE API] Response missing asin for ${this.asin}; using request ASIN as fallback`
			)
		}
		const contentType = product?.content_delivery_type

		// Check for content type mismatch (e.g., podcast instead of book)
		if (contentType === 'PodcastParent') {
			throw new ContentTypeMismatchError(
				ErrorMessageContentTypeMismatch(this.asin, 'podcast', 'book'),
				{ asin: this.asin, requestedType: 'book', actualType: 'PodcastParent' }
			)
		}

		// Only MultiPartBook and SinglePartBook are book-shaped content types.
		// recognizedContentTypes also includes AudioPart, SinglePartIssue,
		// PodcastEpisode, BookSeries, Periodical, Bundle — those are NOT books and
		// should not be parsed as ApiBook.
		const bookContentTypes = ['MultiPartBook', 'SinglePartBook'] as const
		// Present but not a book type → reject with a clear error instead of
		// silently storing a non-book that later fails as "Data type is not ApiBook".
		if (contentType !== undefined && !bookContentTypes.includes(contentType as never)) {
			throw new ContentTypeMismatchError(
				ErrorMessageContentTypeMismatch(this.asin, contentType, 'book'),
				{ asin: this.asin, requestedType: 'book', actualType: contentType }
			)
		}
		// Missing content_delivery_type → fall back to baseShape (some catalog
		// responses omit it entirely) and let fetchProductState surface a delisted/
		// region-unavailable NotFoundError if baseShape also fails.
		if (!contentType) {
			// Try parsing with baseShape directly (fallback for missing type)
			const baseResult = baseShape.safeParse(product)
			if (baseResult.success) {
				// Log missing type for future analysis
				this.logger?.warn(
					`[AUDIBLE API] Missing content_delivery_type for ASIN ${this.asin}; falling back to baseShape`
				)
				// Set the discriminant for the fallback type
				this.audibleResponse = fallbackShape.parse({
					...baseResult.data,
					content_delivery_type: 'Unknown'
				})
				// The fallback wrapper's response_groups is not validated:
				// captured as [] (unavailable provenance) while the own keys
				// remain independently valid evidence.
				this.captureHistoryEvidence(undefined)
				return this.getFinalData()
			}
			// baseShape also failed - fetch product_state for a specific error
			const productState = await this.fetchProductState()
			if (productState && DELISTED_STATES.includes(productState)) {
				throw new NotFoundError(ErrorMessageProductDelisted(this.asin, productState, this.region), {
					asin: this.asin,
					code: 'PRODUCT_DELISTED',
					productState
				})
			}
			throw new NotFoundError(ErrorMessageRegion(this.asin, this.region), {
				asin: this.asin,
				code: 'REGION_UNAVAILABLE'
			})
		}

		// Parse response with zod for known content_delivery_type values
		const response = AudibleProductSchema.safeParse(jsonResponse)
		// Handle error if response is not valid
		if (!response.success) {
			// Get the key 'path' from the first issue
			const issuesPath = response.error.issues[0].path
			// Get the last key from the path, which is the key that is missing
			const key = issuesPath[issuesPath.length - 1]

			// Throw error with the missing key
			throw new Error(ErrorMessageRequiredKey(this.asin, String(key), 'exist'))
		}

		// Set response to class variable on success
		this.audibleResponse = response.data.product

		this.captureHistoryEvidence(jsonResponse)

		// Return final data
		return this.getFinalData()
	}
}

export default ApiHelper
