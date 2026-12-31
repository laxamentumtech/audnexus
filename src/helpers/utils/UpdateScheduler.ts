import type { FastifyRedis } from '@fastify/redis'
import type { FastifyBaseLogger } from 'fastify'
import type { Redis } from 'ioredis'
import type { ObjectId } from 'mongodb'

import AuthorModel from '#config/models/Author'
import BookModel from '#config/models/Book'
import ChapterModel from '#config/models/Chapter'
import { getPerformanceConfig } from '#config/performance'
import { ContentTypeMismatchError } from '#helpers/errors/ApiErrors'
import AuthorShowHelper from '#helpers/routes/AuthorShowHelper'
import BookShowHelper from '#helpers/routes/BookShowHelper'
import ChapterShowHelper from '#helpers/routes/ChapterShowHelper'
import { registerSuccess, sleepCooldown } from '#helpers/utils/adaptiveCooldown'
import {
	type BatchProcessSummary,
	normalizeRegion,
	processBatchByRegion
} from '#helpers/utils/batchProcessor'
import { jitteredSleep } from '#helpers/utils/jitteredSleep'
import {
	ASIN_REGION_UPDATED_PROJECTION,
	iterateStaleKeyset,
	type StaleDocumentWithRegion,
	staleKeysetFindAdapter
} from '#helpers/utils/keyset'
import { UpstreamGoneError } from '#helpers/utils/upstreamGone'
import { withDeadline } from '#helpers/utils/withDeadline'
import { NoticeUpdateScheduled } from '#static/messages'

// Maximum per-region concurrency limit
const MAX_PER_REGION_CONCURRENCY = 5

/** What one document's update did: papr wrote it (`updated`), the upstream had
 * nothing usable but the row is not dead (`unchanged` — recency gate, swallowed
 * REGION_UNAVAILABLE/PRODUCT_DELISTED, no chapters, static content-type
 * rejection), or the page no longer exists (`gone`). Only `unchanged` and
 * `gone` are marked checked; transient failures are not. */
type ItemOutcome = 'updated' | 'unchanged' | 'gone'

/** Per-pass result, replacing the aggregate-summary plumbing. */
export interface PassSummary {
	total: number
	updated: number
	unchanged: number
	gone: number
	failures: number
}

/** The `$currentDate` update papr's generated update type does not model. */
type CheckedUpdate = { $currentDate: { updatedAt: true } }

/** The one papr method this file needs outside the generated generics:
 * `updateOne` with a `$currentDate` update and an optional validation bypass.
 * Papr's `bypassDocumentValidation` option is not part of the generated model
 * signature. */
type CheckedWriter = {
	updateOne: (
		filter: { _id: ObjectId },
		update: CheckedUpdate,
		options?: { bypassDocumentValidation: boolean }
	) => Promise<unknown>
}

/** MongoDB rejects a strict-validator write with code 121
 * (`DocumentValidationFailure`). */
function isDocumentValidationFailure(error: unknown): boolean {
	if (typeof error !== 'object' || error === null || !('code' in error)) return false
	return error.code === 121
}

class UpdateScheduler {
	redis: Redis | null
	logger: FastifyBaseLogger
	constructor(redis: Redis | null, logger: FastifyBaseLogger) {
		this.redis = redis
		this.logger = logger
	}

	/**
	 * Walk a collection's staleness window in `{ updatedAt: 1, _id: 1 }`-ordered
	 * batches, invoking the callback for each batch. Memory stays bounded to one
	 * batch regardless of collection size. Delegates to the shared
	 * `iterateStaleKeyset` primitive.
	 */
	private async processStaleDocs(
		model: typeof AuthorModel | typeof BookModel | typeof ChapterModel,
		processBatch: (batch: StaleDocumentWithRegion[]) => Promise<boolean | void>
	): Promise<void> {
		const config = getPerformanceConfig()
		const staleBefore = new Date(Date.now() - config.UPDATE_THRESHOLD_DAYS * 86_400_000)
		await iterateStaleKeyset(
			staleKeysetFindAdapter(model),
			{
				projection: ASIN_REGION_UPDATED_PROJECTION,
				batchSize: config.SCHEDULER_BATCH_SIZE,
				staleBefore
			},
			processBatch
		)
	}

	/**
	 * Mark a stale row as checked without touching content: `$currentDate` is the
	 * one write that makes the row leave the staleness window the walk selects on.
	 * Cast matches the papr-generics bypass in keyset.ts (`$currentDate` is a
	 * standard Mongo operator papr's update type does not model).
	 *
	 * The validated write is the first attempt so a worker role that can update
	 * but cannot bypass validation keeps marking ordinary rows. A legacy row can
	 * predate the strict collection validator and lack required content fields,
	 * which rejects the metadata-only write for unrelated missing data; only
	 * that failure earns one retry with the bypass, and no content can slip past
	 * validation because the update touches only `updatedAt`. Same rationale as
	 * `BookBackfillHelper.markNonBook`.
	 */
	private async markChecked(
		model: typeof AuthorModel | typeof BookModel | typeof ChapterModel,
		id: ObjectId
	): Promise<void> {
		const writer = model as unknown as CheckedWriter
		const filter = { _id: id }
		const update: CheckedUpdate = { $currentDate: { updatedAt: true } }
		try {
			await writer.updateOne(filter, update)
		} catch (error) {
			if (!isDocumentValidationFailure(error)) throw error
			await writer.updateOne(filter, update, { bypassDocumentValidation: true })
		}
	}

	/**
	 * Process a single stale document: run its type's show helper under the
	 * per-item deadline, map the result to an outcome, and apply the shared
	 * pacing (serial jitter + adaptive cooldown) after every item including
	 * failures. The three public wrappers keep the per-type helper selection
	 * and deadline label.
	 */
	private async processItem(
		makeHelper: (
			asin: string,
			region: string
		) => {
			handler: () => Promise<unknown>
			fetchedFreshData: boolean
			persisted: boolean
		},
		labelPrefix: string,
		doc: StaleDocumentWithRegion,
		options: { withDelay: boolean } = { withDelay: false }
	): Promise<ItemOutcome> {
		const helper = makeHelper(doc.asin, doc.region ?? 'us')
		try {
			const timeoutMs = getPerformanceConfig().SCHEDULER_ITEM_TIMEOUT_MS
			await withDeadline(helper.handler(), timeoutMs, `${labelPrefix} ${doc.asin}`)
			// Cooldown decay keys on a real upstream fetch…
			if (helper.fetchedFreshData) registerSuccess()
			// …but "did the row move into the staleness window's past" keys on
			// persistence, not on the fetch.
			return helper.persisted ? 'updated' : 'unchanged'
		} catch (error) {
			if (error instanceof UpstreamGoneError) return 'gone'
			// A content-type rejection is a static upstream fact: a
			// SinglePartIssue is not a book on this pass and will not become
			// one on the next. Mark the row checked (the `unchanged` outcome)
			// instead of logging it as an error and inflating `failures` on
			// every scheduled pass. On-demand requests keep their
			// CONTENT_TYPE_MISMATCH/400 contract — this only classifies the
			// background reconcile. See BookBackfillHelper's terminal
			// handling of the same typed error.
			if (error instanceof ContentTypeMismatchError) {
				this.logger.debug(
					`${labelPrefix} item skipped upstream: asin=${doc.asin} region=${normalizeRegion(doc.region)} contentType=${error.details?.actualType ?? 'unknown'}`
				)
				return 'unchanged'
			}
			throw error
		} finally {
			// Pacing jitter is a serial-walk concern (items are sequential
			// there); in parallel mode the per-region concurrency limit is the
			// pacing.
			if (options.withDelay) {
				await jitteredSleep()
			}
			// Adaptive upstream-pressure cooldown (see adaptiveCooldown.ts):
			// runs in BOTH modes and after failures. Sits outside the item
			// deadline on purpose: a 2-hour cooldown must not be cut.
			await sleepCooldown()
		}
	}

	/**
	 * Process a single author update
	 */
	private processAuthor(
		author: StaleDocumentWithRegion,
		options?: { withDelay: boolean }
	): Promise<ItemOutcome> {
		return this.processItem(
			(asin, region) =>
				new AuthorShowHelper(
					asin,
					{ region, update: '1' },
					this.redis as unknown as FastifyRedis | null,
					{
						logger: this.logger,
						includeSimilar: getPerformanceConfig().SCHEDULER_AUTHOR_INCLUDE_SIMILAR
					}
				),
			'author',
			author,
			options
		)
	}

	/**
	 * Process a single book update
	 */
	private processBook(
		book: StaleDocumentWithRegion,
		options?: { withDelay: boolean }
	): Promise<ItemOutcome> {
		return this.processItem(
			(asin, region) =>
				new BookShowHelper(
					asin,
					{ region, update: '1' },
					this.redis as unknown as FastifyRedis | null,
					{ logger: this.logger }
				),
			'book',
			book,
			options
		)
	}

	/**
	 * Process a single chapter update
	 */
	private processChapter(
		chapter: StaleDocumentWithRegion,
		options?: { withDelay: boolean }
	): Promise<ItemOutcome> {
		return this.processItem(
			(asin, region) =>
				new ChapterShowHelper(
					asin,
					{ region, update: '1' },
					this.redis as unknown as FastifyRedis | null,
					{ logger: this.logger }
				),
			'chapters',
			chapter,
			options
		)
	}

	/**
	 * Walk one collection's staleness window in bounded `{ updatedAt: 1, _id: 1 }`
	 * batches, updating every document via the per-document callback. Uses
	 * parallel processing with per-region concurrency control when
	 * USE_PARALLEL_SCHEDULER is enabled; otherwise processes sequentially with a
	 * delay between requests. Honors the SCHEDULER_MAX_ITEMS cap by ending the
	 * walk (the iterator stops when the batch callback returns `false`).
	 */
	private async runPaginatedUpdate(
		label: string,
		model: typeof AuthorModel | typeof BookModel | typeof ChapterModel,
		processOne: (
			doc: StaleDocumentWithRegion,
			options: { withDelay: boolean }
		) => Promise<ItemOutcome>
	): Promise<PassSummary> {
		const config = getPerformanceConfig()
		const batchSummary = this.createEmptySummary()
		let total = 0
		let updated = 0
		let unchanged = 0
		let gone = 0
		let failures = 0
		const hitCap = () => config.SCHEDULER_MAX_ITEMS > 0 && total >= config.SCHEDULER_MAX_ITEMS
		// Per-region cap for the parallel dispatch; declared here so the
		// post-walk summary (below the if/else) can log it for both modes.
		const perRegionLimit = Math.min(config.SCHEDULER_CONCURRENCY, MAX_PER_REGION_CONCURRENCY)

		if (!config.USE_PARALLEL_SCHEDULER) {
			await this.processStaleDocs(model, async (docs) => {
				this.logger.debug(`${label} batch: ${docs.length} items`)
				batchSummary.total += docs.length
				for (const doc of docs) {
					if (hitCap()) break
					const region = normalizeRegion(doc.region)
					total += 1
					batchSummary.regions[region] = (batchSummary.regions[region] ?? 0) + 1
					try {
						const outcome = await processOne(doc, { withDelay: true })
						if (outcome === 'updated') {
							updated += 1
						} else {
							if (outcome === 'gone') {
								gone += 1
								this.logger.debug(`${label} item gone upstream: asin=${doc.asin} region=${region}`)
							} else {
								unchanged += 1
							}
							await this.markChecked(model, doc._id)
						}
						// Count success only after the markChecked write lands:
						// a rejected markChecked must be a failure, not both a
						// success (batch summary) and a failure.
						batchSummary.success += 1
					} catch (error) {
						this.logger.error(error)
						batchSummary.failures += 1
						failures += 1
					}
				}
				this.logger.info(
					`${label} pass: checked=${total} updated=${updated} unchanged=${unchanged} gone=${gone} failures=${failures}`
				)
				// Decided from `total`, not from a "saw a later item" flag: the
				// item that brings total to the cap is usually the last item of the
				// batch, which would otherwise return undefined and let the
				// iterator fetch one more page.
				return hitCap() ? false : undefined
			})
		} else {
			await this.processStaleDocs(model, async (docs) => {
				// The cap must truncate the batch BEFORE dispatch (the default
				// batch is 1,000, so a post-hoc check cannot honor a small
				// allowance).
				const remaining =
					config.SCHEDULER_MAX_ITEMS > 0 ? config.SCHEDULER_MAX_ITEMS - total : docs.length
				const slice = remaining < docs.length ? docs.slice(0, remaining) : docs
				if (slice.length === 0) return false
				this.logger.debug(`${label} batch: ${slice.length} items`)
				batchSummary.total += slice.length
				const { summary } = await processBatchByRegion(
					slice,
					async (doc) => {
						const region = normalizeRegion(doc.region)
						total += 1
						batchSummary.regions[region] = (batchSummary.regions[region] ?? 0) + 1
						try {
							const outcome = await processOne(doc, { withDelay: false })
							if (outcome === 'updated') {
								updated += 1
							} else {
								if (outcome === 'gone') {
									gone += 1
									this.logger.debug(
										`${label} item gone upstream: asin=${doc.asin} region=${region}`
									)
								} else {
									unchanged += 1
								}
								await this.markChecked(model, doc._id)
							}
							// Success only after the markChecked write lands
							// (serial branch rationale applies here too).
							batchSummary.success += 1
							return outcome
						} catch (error) {
							this.logger.error(error)
							batchSummary.failures += 1
							failures += 1
							return undefined
						}
					},
					{ concurrency: config.SCHEDULER_CONCURRENCY, maxPerRegion: perRegionLimit }
				)
				this.logger.info(
					`${label} pass: checked=${total} updated=${updated} unchanged=${unchanged} gone=${gone} failures=${failures}`
				)
				batchSummary.maxConcurrencyObserved = summary.maxConcurrencyObserved
				return hitCap() ? false : undefined
			})
		}

		this.logBatchSummary(label, batchSummary, config.SCHEDULER_CONCURRENCY, perRegionLimit)
		this.logger.info(
			`${label} pass complete: checked=${total} updated=${updated} unchanged=${unchanged} gone=${gone} failures=${failures}`
		)
		return { total, updated, unchanged, gone, failures }
	}

	/**
	 * Update all stale authors
	 * Uses parallel processing when USE_PARALLEL_SCHEDULER feature flag is enabled
	 */
	async updateAuthors(): Promise<PassSummary> {
		this.logger.debug(NoticeUpdateScheduled('Authors'))
		this.logMemoryUsage('authors:start')
		const pass = await this.runPaginatedUpdate('Authors', AuthorModel, (author, options) =>
			this.processAuthor(author, options)
		)
		this.logMemoryUsage('authors:complete')
		return pass
	}

	/**
	 * Update all stale books
	 * Uses parallel processing when USE_PARALLEL_SCHEDULER feature flag is enabled
	 */
	async updateBooks(): Promise<PassSummary> {
		this.logger.debug(NoticeUpdateScheduled('Books'))
		this.logMemoryUsage('books:start')
		const pass = await this.runPaginatedUpdate('Books', BookModel, (book, options) =>
			this.processBook(book, options)
		)
		this.logMemoryUsage('books:complete')
		return pass
	}

	/**
	 * Update all stale chapters
	 * Uses parallel processing when USE_PARALLEL_SCHEDULER feature flag is enabled
	 */
	async updateChapters(): Promise<PassSummary> {
		this.logger.debug(NoticeUpdateScheduled('Chapters'))
		this.logMemoryUsage('chapters:start')
		const pass = await this.runPaginatedUpdate('Chapters', ChapterModel, (chapter, options) =>
			this.processChapter(chapter, options)
		)
		this.logMemoryUsage('chapters:complete')
		return pass
	}

	private createEmptySummary(): BatchProcessSummary {
		return { total: 0, success: 0, failures: 0, regions: {}, maxConcurrencyObserved: 0 }
	}

	private logBatchSummary(
		label: string,
		summary: BatchProcessSummary,
		concurrency: number,
		perRegionLimit: number
	) {
		this.logger.debug(
			`${label} batch complete: total=${summary.total} success=${summary.success} failures=${summary.failures}`
		)
		this.logger.debug(
			`${label} batch regions: ${Object.keys(summary.regions).length} maxConcurrency=${summary.maxConcurrencyObserved}`
		)
		if (summary.maxConcurrencyObserved > concurrency) {
			this.logger.warn(
				`${label} batch exceeded configured concurrency (${summary.maxConcurrencyObserved}/${concurrency})`
			)
		}
		this.logger.debug(`${label} batch per-region limit: ${perRegionLimit}`)
	}

	private logMemoryUsage(stage: string) {
		const usage = process.memoryUsage()
		const toMb = (value: number) => Math.round((value / 1024 / 1024) * 100) / 100
		this.logger.debug(
			`UpdateScheduler memory ${stage}: heapUsed=${toMb(usage.heapUsed)}MB rss=${toMb(usage.rss)}MB`
		)
	}
}

export default UpdateScheduler
