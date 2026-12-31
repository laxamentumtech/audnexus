import { FastifyRedis } from '@fastify/redis'
import type { FastifyBaseLogger } from 'fastify'

import { isBookHistoryEnabled } from '#config/bookHistory'
import type { AuthorDocument } from '#config/models/Author'
import type { BookDocument } from '#config/models/Book'
import type { ChapterDocument } from '#config/models/Chapter'
import { bookHistoryStore } from '#config/papr'
import { getPerformanceConfig } from '#config/performance'
import {
	ApiAuthorProfile,
	ApiAuthorProfileSchema,
	ApiBook,
	ApiBookSchema,
	ApiChapter,
	ApiChapterSchema,
	ApiQueryString
} from '#config/types'
import AuthorApiHelper from '#helpers/authors/audible/ApiHelper'
import type { PrefetchedApiProduct } from '#helpers/books/audible/ApiBatchHelper'
import BookApiHelper from '#helpers/books/audible/ApiHelper'
import ChapterHelper from '#helpers/books/audible/ChapterHelper'
import PaprAudibleAuthorHelper from '#helpers/database/papr/audible/PaprAudibleAuthorHelper'
import PaprAudibleBookHelper from '#helpers/database/papr/audible/PaprAudibleBookHelper'
import PaprAudibleChapterHelper from '#helpers/database/papr/audible/PaprAudibleChapterHelper'
import RedisHelper from '#helpers/database/redis/RedisHelper'
import { NotFoundError } from '#helpers/errors/ApiErrors'
import SharedHelper from '#helpers/utils/shared'
import {
	ErrorMessageDataType,
	ErrorMessageMissingOriginal,
	ErrorMessageUpdate
} from '#static/messages'

/** Trailing optional behavior, collapsed into one options object: the
 * positional optional flags once swapped silently between call sites. */
export interface ShowHelperOptions {
	logger?: FastifyBaseLogger
	/** Bypass the recency gate (the ratings backfill). */
	forceUpdate?: boolean
	/** Public author lookups only. Scheduled updates never load the author page. */
	includeSimilar?: 'first' | 'missing'
	allowGenreFallback?: boolean
	/** Product already fetched by the multi-ASIN endpoint. */
	prefetched?: PrefetchedApiProduct
	/** History generation reserved before a batched fetch. */
	reservedGeneration?: number
}

export default class GenericShowHelper {
	asin: string
	options: ApiQueryString
	originalData: AuthorDocument | BookDocument | ChapterDocument | null = null
	paprHelper: PaprAudibleAuthorHelper | PaprAudibleBookHelper | PaprAudibleChapterHelper
	redisHelper: RedisHelper
	schema: typeof ApiAuthorProfileSchema | typeof ApiBookSchema | typeof ApiChapterSchema
	sharedHelper: SharedHelper
	type: 'author' | 'book' | 'chapter'
	logger?: FastifyBaseLogger
	forceUpdate?: boolean
	/** Product already fetched by the multi-ASIN endpoint; consumed once by
	 * the book API helper instead of a per-book HTTP request. */
	prefetched?: PrefetchedApiProduct
	/** History generation reserved before a batched fetch. Reusing it keeps
	 * the fence ordered by fetch start, not by when the batch result was
	 * consumed. */
	reservedGeneration?: number
	/** True after handler() resolved with data that came from a fresh upstream
	 * fetch (including the pre-order transient path). False when the handler
	 * returned stored/projection data without hitting upstream — the recency
	 * gate and the REGION_UNAVAILABLE/PRODUCT_DELISTED fallback. Consumers
	 * like the scheduler's adaptive cooldown use this to decide whether a
	 * resolved item was a genuinely usable fetch (registerSuccess) or a no-op
	 * that must not relax the cooldown. */
	fetchedFreshData = false
	/** The freshly fetched data before persistence. Exposed so repair jobs
	 * (the ratings backfill) can salvage a field the full-document write
	 * declined to persist — e.g. the equal-projection short-circuit returns
	 * the stored row untouched, so a ratings block present only on the
	 * fresh fetch is salvaged from here. Stored genres are preserved by the
	 * genre-preserving merge inside the write, not by returning the stored
	 * row. */
	freshData?: ApiAuthorProfile | ApiBook | ApiChapter
	/** True once the freshly fetched data was actually written to MongoDB.
	 * False for the pre-order transient path (no persistence) and for the
	 * chapter-without-chapters path — both must be marked checked by the
	 * scheduler, so they must not be reported as `updated`. */
	persisted = false
	/** The history store's disposition for the last persistence (history-
	 * enabled books only). Distinguishes a genre-guard rejection — where a
	 * pure field addition (the ratings repair) is still valid — from a
	 * `stale` generation (a concurrent writer owns the fence) or an
	 * equal-projection short-circuit, where re-writing the field would
	 * bypass the generation fence for no reason. */
	historyDisposition?: 'accepted' | 'rejected' | 'stale' | 'transient'
	protected readonly includeSimilar: ShowHelperOptions['includeSimilar']
	private readonly allowGenreFallback: boolean
	/** The history generation the last fetch was reserved under (history-
	 * enabled books only): the pre-reserved batch generation when supplied,
	 * otherwise the on-the-fly reservation. Repair jobs revalidate the
	 * fence against it, because the disposition's non-staleness proof is
	 * only as fresh as the persistence transaction. */
	persistedGeneration?: number
	constructor(
		asin: string,
		options: ApiQueryString,
		redis: FastifyRedis | null,
		type: 'author' | 'book' | 'chapter',
		showOptions: ShowHelperOptions = {}
	) {
		this.asin = asin
		this.options = options
		this.type = type
		this.logger = showOptions.logger
		this.forceUpdate = showOptions.forceUpdate
		this.includeSimilar = showOptions.includeSimilar
		this.allowGenreFallback = showOptions.allowGenreFallback ?? false
		this.prefetched = showOptions.prefetched
		this.reservedGeneration = showOptions.reservedGeneration
		this.paprHelper = this.setupPaprHelper()
		this.redisHelper = new RedisHelper(redis, type, asin, options.region, this.logger)
		this.schema = this.setupSchema()
		this.sharedHelper = new SharedHelper()
	}

	/**
	 * Return the error message for the data type based on the type
	 * @returns {Error}
	 */
	errorMessageDataType(): Error {
		const fullType =
			this.type === 'author' ? 'ApiAuthorProfile' : this.type === 'book' ? 'ApiBook' : 'ApiChapter'
		return new Error(ErrorMessageDataType(this.asin, fullType))
	}

	/**
	 * Run the respective type's process() method
	 * @returns {Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined>}
	 * @throws {Error} Invalid type
	 */
	getNewData(
		bookHelper?: BookApiHelper
	): Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined> {
		if (this.type === 'author') {
			const helper = new AuthorApiHelper(this.asin, this.options.region, this.logger)
			return helper.process(this.includeSimilar !== undefined && !this.originalData)
		} else if (this.type === 'book') {
			const helper = bookHelper ?? new BookApiHelper(this.asin, this.options.region, this.logger)
			return helper.process(this.prefetched, this.allowGenreFallback)
		} else {
			const helper = new ChapterHelper(this.asin, this.options.region, this.logger)
			return helper.process()
		}
	}

	/**
	 * Setup the paprHelper based on the type
	 * @returns {PaprAudibleAuthorHelper | PaprAudibleBookHelper | PaprAudibleChapterHelper}
	 * @throws {Error} Invalid type
	 */
	setupPaprHelper(): PaprAudibleAuthorHelper | PaprAudibleBookHelper | PaprAudibleChapterHelper {
		if (this.type === 'author') {
			return new PaprAudibleAuthorHelper(this.asin, this.options, this.logger)
		} else if (this.type === 'book') {
			return new PaprAudibleBookHelper(this.asin, this.options, this.logger)
		} else {
			return new PaprAudibleChapterHelper(this.asin, this.options, this.logger)
		}
	}

	/**
	 * Setup the schema based on the type
	 * @returns {typeof ApiAuthorProfileSchema | typeof ApiBookSchema | typeof ApiChapterSchema}
	 * @throws {Error} Invalid type
	 */
	setupSchema(): typeof ApiAuthorProfileSchema | typeof ApiBookSchema | typeof ApiChapterSchema {
		if (this.type === 'author') {
			return ApiAuthorProfileSchema
		} else if (this.type === 'book') {
			return ApiBookSchema
		} else {
			return ApiChapterSchema
		}
	}

	/**
	 * Get the original data from the database
	 * @returns {Promise<AuthorDocument | BookDocument | ChapterDocument | null>}
	 */
	async getDataFromPapr(): Promise<AuthorDocument | BookDocument | ChapterDocument | null> {
		return (await this.paprHelper.findOne()).data
	}

	/**
	 * Get the data with projections,
	 * making sure the data is the correct type.
	 * Then sort the data and return it.
	 * @returns {Promise<ApiAuthorProfile | ApiBook | ApiChapter>}
	 * @throws {Error} Data is null or not the correct type
	 */
	async getDataWithProjection(): Promise<ApiAuthorProfile | ApiBook | ApiChapter> {
		// 1. Get data with projections
		const data = await this.paprHelper.findOneWithProjection()
		// Make sure data is not null
		if (data.data === null) throw this.errorMessageDataType()

		// 2. Sort data if feature flag enabled (adds O(n log n) overhead)
		const perfConfig = getPerformanceConfig()
		const dataToParse = perfConfig.USE_SORTED_KEYS
			? this.sharedHelper.sortObjectByKeys(data.data)
			: data.data
		// Parse the data to make sure it's the correect type
		const parsed = this.schema.safeParse(dataToParse)
		// If the data is not the correct type, throw an error
		if (!parsed.success) throw this.errorMessageDataType()
		return parsed.data
	}

	/**
	 * A book is a pre-order when its freshly-fetched releaseDate is strictly in
	 * the future. Pre-order metadata is provisional and must not be persisted.
	 */
	private isPreOrder(data: ApiAuthorProfile | ApiBook | ApiChapter | undefined): boolean {
		return this.type === 'book' && !!data && (data as ApiBook).releaseDate > new Date()
	}

	/**
	 * Get the new data and pass it to the paprHelper to create or update the data
	 * Then, set redis cache and return the data
	 * @returns {Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined>}
	 * @throws {Error} Data is null or not the correct type
	 */
	async createOrUpdateData(): Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined> {
		// 1. Place the new data into the paprHelper. History-enabled book
		// fetches run through the same API helper that is the
		// final consumer of the fetch session: its generation is reserved
		// before the fetch (a failed fetch consumes it, establishing no
		// resources) and its evidence is read after a success.
		const captureHistory = this.type === 'book' && isBookHistoryEnabled()
		const bookHelper =
			this.type === 'book'
				? new BookApiHelper(this.asin, this.options.region, this.logger, captureHistory)
				: undefined
		let generation: number | undefined
		if (captureHistory) {
			generation =
				this.reservedGeneration ??
				(await bookHistoryStore.reserveGeneration(this.asin, this.options.region))
			// Expose the generation the fetch was reserved under even when
			// the fetch itself fails before persistence: a terminal
			// content-type rejection consumes the reservation (the fence is
			// ordered by fetch start), so the marker write the backfill
			// fences on it must be able to recover it from the failed
			// fetch.
			this.reservedGeneration = generation
		}
		const newData = await this.getNewData(bookHelper)
		this.freshData = newData
		// Special handling for chapter undefined
		if (this.type == 'chapter' && !newData) return undefined

		// From here on the returned data came from a fresh upstream fetch
		// (persistence below only stores it) — the usable-fetch signal for
		// the adaptive cooldown.
		this.fetchedFreshData = true

		// Pre-order books carry provisional metadata that can change before release;
		// skip persistence only when we already have a cached/stored record to serve
		// (this.originalData is not null). First-time fetches with no existing record
		// proceed through the normal persistence path.
		if (this.isPreOrder(newData) && this.originalData !== null) {
			this.logger?.info(
				`Pre-order book ${this.asin} (releaseDate ${(newData as ApiBook).releaseDate.toISOString()}): returning transient data, skipping persistence.`
			)
			return newData
		}

		if (bookHelper && generation !== undefined) {
			return await this.persistBookWithHistory(bookHelper, generation, newData as ApiBook)
		}

		if (bookHelper) {
			;(this.paprHelper as PaprAudibleBookHelper).setData(
				newData as ApiBook,
				bookHelper.defaultedFields
			)
		} else {
			this.paprHelper.setData(newData as never)
		}
		// Chapter-undefined already returned above; other types always resolve
		// data on a fresh fetch.
		return await this.persistFreshData()
	}

	/**
	 * Shared persistence tail: write the fresh data through the papr helper,
	 * read it back with projections, and refresh the redis cache. Tracks the
	 * `persisted` write flag for the adaptive cooldown. Callers have already
	 * placed the data into the papr helper.
	 */
	private async persistFreshData(): Promise<ApiAuthorProfile | ApiBook | ApiChapter> {
		// 2. Create or update the data
		const dataToReturn = await this.paprHelper.createOrUpdate()
		if (dataToReturn.data === null) throw this.errorMessageDataType()
		// `createOrUpdate()` resolves without writing when the fetched data is
		// identical to what is stored (the papr helpers return
		// `modified: false`), so `persisted` must track the write, not the
		// resolution. The pre-order transient path returned before this call,
		// so the flag is false for it by construction.
		this.persisted = dataToReturn.modified === true

		// 3. Get the data with projections
		const data = await this.getDataWithProjection()

		// 4. Update or create the data in redis
		this.redisHelper.setOne(data)

		return data
	}

	/**
	 * History-enabled book persistence: transactional persist of the current
	 * book + baselines + optional revision under the reserved generation,
	 * then the redis cache.
	 */
	private async persistBookWithHistory(
		bookHelper: BookApiHelper,
		generation: number,
		newData: ApiBook
	): Promise<ApiBook> {
		this.persistedGeneration = generation
		const region = this.options.region
		const observation = bookHelper.getHistoryObservation()
		if (!observation) {
			// Failed to produce evidence on a resolved fetch (e.g. response
			// without parsed product evidence). The reserved generation is
			// consumed without establishing resources; the update proceeds
			// through the ordinary papr path, which retains the legacy
			// write behavior for this run.
			this.logger?.warn(`History evidence missing for ${this.asin}; persisting via legacy path.`)
			const paprHelper = this.paprHelper as PaprAudibleBookHelper
			paprHelper.setData(newData, bookHelper.defaultedFields)
			return (await this.persistFreshData()) as ApiBook
		}
		const result = await bookHistoryStore.persistObservation({
			asin: this.asin,
			region,
			generation,
			book: newData,
			defaultedFields: bookHelper.defaultedFields,
			observation
		})
		if (result.disposition === 'rejected') {
			// Same outcome class as the disabled-mode genre safeguard: the
			// update is refused and the stored projection stands with 200.
			// Expose the disposition so repair jobs can target exactly this
			// rejection (a `stale` fence or an equal short-circuit must NOT
			// trigger a direct write).
			this.historyDisposition = result.disposition
			const stored = (await this.getDataWithProjection()) as ApiBook
			await this.cacheBookBestEffort(stored)
			return stored
		}
		if (result.disposition === 'stale' && result.data === null) {
			// A concurrent delete left the generation stale with no current
			// row: the book is gone.
			throw new NotFoundError(`Book ${this.asin} not found in region ${region}`)
		}
		if (result.data === null) throw this.errorMessageDataType()
		this.historyDisposition = result.disposition
		if (result.disposition === 'accepted') await this.cacheBookBestEffort(result.data)
		// Track the write, not the acceptance: an accepted-but-unmodified
		// observation (the equal short-circuit) still needs `markChecked` and
		// must not be reported as an update.
		this.persisted = result.modified === true
		return result.data
	}

	/**
	 * Best-effort redis cache refresh after a committed history write:
	 * `setOne` rethrows on a cache failure, and a committed persistence must
	 * not become a 500 on a cache outage — the next read repopulates the
	 * key from the stored data. This wrapper emits the single error line
	 * (the redis-layer log is suppressed via `log: false`).
	 */
	private async cacheBookBestEffort(data: ApiBook): Promise<void> {
		try {
			// `log: false` — this wrapper emits the single actionable line
			// (which book, that the data is persisted); the redis-layer log is
			// suppressed so a cache failure does not emit two error lines.
			await this.redisHelper.setOne(data, { log: false })
		} catch (error) {
			this.logger?.error(
				`History cache refresh failed for book ${this.asin} (data is persisted): ${String(error)}`
			)
		}
	}

	/**
	 * Check if the data is updated recently by comparing the timestamps of updatedAt
	 */
	isUpdatedRecently(): boolean {
		if (!this.originalData) {
			return false
		}
		return this.sharedHelper.isRecentlyUpdated(this.originalData)
	}

	/**
	 * Actions to run when an update is requested.
	 * @returns {Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined>}
	 * @throws {Error} Missing original data
	 */
	async updateActions(): Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined> {
		if (!this.originalData) throw new Error(ErrorMessageMissingOriginal(this.asin, this.type))
		// 1. Check if the data is updated recently — bypassed when forceUpdate is
		// set (e.g. the ratings backfill), which must re-fetch every book it targets
		if (!this.forceUpdate && this.isUpdatedRecently()) return this.getDataWithProjection()

		// 2. Update the data,
		// return undefined for chapters if the data is not updated
		// Return the original data if there is an error
		const dataOnError = this.type === 'chapter' ? undefined : this.originalData
		const data =
			(await this.createOrUpdateData()
				.then((data) => data)
				.catch((err) => {
					// If the product is no longer available on Audible (delisted or
					// region-unavailable) but we have existing data, preserve it.
					// Only swallow NotFoundErrors with specific codes; rethrow others.
					if (err instanceof NotFoundError) {
						const code = err.details?.code
						if (code === 'REGION_UNAVAILABLE' || code === 'PRODUCT_DELISTED') {
							this.logger?.warn(
								`Update failed for ${this.type} ${this.asin}: ${err.message}. Returning existing data.`
							)
							return this.getDataWithProjection()
						}
						throw err
					}
					// Preserve other custom errors with statusCode (ContentTypeMismatchError, BadRequestError)
					if (err instanceof Error && 'statusCode' in err) {
						throw err
					}
					// If err is already an Error instance, rethrow it as-is
					if (err instanceof Error) {
						throw err
					}
					// Otherwise wrap with string conversion
					throw new Error(String(err), { cause: err })
				})) || dataOnError

		// 3. Return the data
		return data
	}

	/**
	 * Main handler for the class
	 * 1. Check redis for data
	 * 2. Check if data exists in DB
	 * 3. If data exists in DB, check if we need to update it
	 * 4. If data does not exist in DB, create it
	 * @returns {Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined>}
	 */
	async handler(): Promise<ApiAuthorProfile | ApiBook | ApiChapter | undefined> {
		// 1.
		// Check if the data exists in redis
		const redisData = await this.redisHelper.findOne()

		// If the data exists in redis, return it. Unless we want to update it
		if (redisData && this.options.update !== '1') {
			const parsed = this.schema.safeParse(redisData)
			if (parsed.success) return parsed.data
		}

		// 2.
		this.originalData = await this.getDataFromPapr()

		if (this.originalData) {
			// 3.
			if (this.options.update === '1') {
				// Try to update the data, if it fails, throw an error
				try {
					return await this.updateActions()
				} catch (err) {
					// Preserve custom errors with statusCode (NotFoundError, BadRequestError)
					if (err instanceof Error && 'statusCode' in err) {
						throw err
					}
					throw new Error(ErrorMessageUpdate(this.asin, this.type), { cause: err })
				}
			}

			// 2.
			const data = await this.getDataWithProjection()

			// Re-set the data in redis
			this.redisHelper.setOne(data)

			return data
		}

		// 4.
		return this.createOrUpdateData()
	}
}
