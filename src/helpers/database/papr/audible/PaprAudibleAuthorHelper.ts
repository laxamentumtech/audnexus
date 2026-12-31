import type { FastifyBaseLogger } from 'fastify'

import AuthorModel, { AuthorDocument } from '#config/models/Author'
import { ApiAuthorProfile, ApiAuthorProfileSchema, ApiQueryString } from '#config/types'
import { isAuthorDocument } from '#config/typing/checkers'
import {
	PaprAuthorDocumentReturn,
	PaprAuthorReturn,
	PaprAuthorSearch,
	PaprDeleteReturn
} from '#config/typing/papr'
import getErrorMessage from '#helpers/utils/getErrorMessage'
import SharedHelper from '#helpers/utils/shared'
import {
	ErrorMessageCreate,
	ErrorMessageDelete,
	ErrorMessageNotFoundInDb,
	ErrorMessageUpdate,
	MessageNoSearchParams,
	NoticeUpdateAsin
} from '#static/messages'

export default class PaprAudibleAuthorHelper {
	asin: string
	authorData!: ApiAuthorProfile
	options: ApiQueryString
	sharedHelper = new SharedHelper()
	logger?: FastifyBaseLogger

	constructor(asin: string, options: ApiQueryString, logger?: FastifyBaseLogger) {
		this.asin = asin
		this.options = options
		this.logger = logger
	}

	/**
	 * Inserts a new author into the DB
	 * using authorData from the constructor
	 */
	async create(): Promise<PaprAuthorReturn> {
		try {
			await AuthorModel.insertOne({
				description: '',
				genres: [],
				image: '',
				similar: [],
				...this.authorData
			})
			return {
				data: (await this.findOneWithProjection()).data,
				modified: true
			}
		} catch (error) {
			const message = getErrorMessage(error)
			this.logger?.error(message)
			throw new Error(ErrorMessageCreate(this.asin, 'author'), { cause: error })
		}
	}

	/**
	 * Deletes an author from the DB
	 * using asin from the constructor
	 */
	async delete(): Promise<PaprDeleteReturn> {
		try {
			const deletedAuthor = await AuthorModel.deleteOne({
				asin: this.asin,
				$or: [{ region: { $exists: false } }, { region: this.options.region }]
			})
			return {
				data: deletedAuthor,
				modified: true
			}
		} catch (error) {
			const message = getErrorMessage(error)
			this.logger?.error(message)
			throw new Error(ErrorMessageDelete(this.asin, 'author'), { cause: error })
		}
	}

	/**
	 * Searches for authors in the DB using options.name
	 * Returns altered Documents using projection.
	 */
	async findByName(): Promise<PaprAuthorSearch> {
		if (!this.options.name) {
			throw new Error(MessageNoSearchParams)
		}
		// Use projection search from mongo until papr implements it natively.
		// https://github.com/plexinc/papr/issues/98
		const found = await AuthorModel.find(
			{ $text: { $search: this.options.name } },
			{
				projection: { _id: 0, asin: 1, name: 1 },
				limit: 25,
				sort: { score: { $meta: 'textScore' } }
			}
		)

		return {
			data: found,
			modified: false
		}
	}

	/**
	 * Finds an author in the DB
	 * using asin from the constructor.
	 * Returns unaltered Document.
	 */
	async findOne(): Promise<PaprAuthorDocumentReturn> {
		const findOneAuthor = await AuthorModel.findOne({
			asin: this.asin,
			$or: [{ region: { $exists: false } }, { region: this.options.region }]
		})

		// Assign type to author data
		const data: AuthorDocument | null = isAuthorDocument(findOneAuthor) ? findOneAuthor : null

		return {
			data: data,
			modified: false
		}
	}

	/**
	 * Finds an author in the DB
	 * using asin from the constructor.
	 * Returns altered Document using projection.
	 */
	async findOneWithProjection(): Promise<PaprAuthorReturn> {
		const findOneAuthor = await AuthorModel.findOne({
			asin: this.asin,
			$or: [{ region: { $exists: false } }, { region: this.options.region }]
		})

		// Parse data to ensure it's the correct type and remove any extra fields
		const dataParsed = ApiAuthorProfileSchema.safeParse(findOneAuthor)
		// Assign data to variable if it's valid, otherwise assign null
		const data = dataParsed.success ? dataParsed.data : null

		return {
			data: data,
			modified: false
		}
	}

	/** Filling recommendations must not reset the metadata refresh clock. */
	async fillMissingSimilar(similar: NonNullable<ApiAuthorProfile['similar']>) {
		await AuthorModel.collection.updateOne(
			{
				asin: this.asin,
				$or: [{ region: { $exists: false } }, { region: this.options.region }],
				'similar.0': { $exists: false }
			},
			{ $set: { similar } }
		)
		return (await this.findOneWithProjection()).data
	}

	/**
	 * Set authorData in the class object
	 */
	setData(authorData: ApiAuthorProfile) {
		this.authorData = authorData
	}

	/** Creates an author or updates fields that the upstream supplied. */
	async createOrUpdate(): Promise<PaprAuthorReturn> {
		const found = await this.findOneWithProjection()
		if (this.options.update !== '1' || !found.data) return this.create()

		const write = this.authorWrite()
		if (this.sharedHelper.isEqualData(found.data, { ...found.data, ...write })) return found

		this.logger?.info(NoticeUpdateAsin(this.asin, 'author'))
		return this.update(write)
	}

	private authorWrite(): Partial<ApiAuthorProfile> {
		const { asin, name, region, description, genres, image, similar, tags } = this.authorData
		return {
			asin,
			name,
			region,
			...(description?.trim() && { description }),
			...(genres?.length && { genres }),
			...(image?.trim() && { image }),
			...(similar?.length && { similar }),
			...(tags?.length && { tags })
		}
	}

	/**
	 * Updates an author in the DB
	 * using asin from the constructor.
	 * Always sets createdAt and updatedAt fields.
	 * Returns altered Document using findOneWithProjection.
	 */
	async update(write = this.authorWrite()): Promise<PaprAuthorReturn> {
		try {
			const found = await this.findOne()
			if (!found.data) {
				throw new Error(ErrorMessageNotFoundInDb(this.asin, 'Author'))
			}
			await AuthorModel.updateOne(
				{ asin: this.asin, $or: [{ region: { $exists: false } }, { region: this.options.region }] },
				{
					$set: { ...write, createdAt: found.data._id.getTimestamp() },
					$currentDate: { updatedAt: true }
				}
			)
			// After updating, return with specific projection
			const updatedAuthor = await this.findOneWithProjection()
			// Set modified to true to indicate that the data has been updated
			updatedAuthor.modified = true
			return updatedAuthor
		} catch (error) {
			const message = getErrorMessage(error)
			this.logger?.error(message)
			throw new Error(ErrorMessageUpdate(this.asin, 'author'), { cause: error })
		}
	}
}
