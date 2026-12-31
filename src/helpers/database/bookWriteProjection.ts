// One effective book projection for the persistence paths: the stored
// public row plus the incoming book's defined values, with retention rules
// for evidence-free fields. The projection — not a partial field list — is
// used for equality, the database write, and the returned/cached response,
// so a row and its response never drift.

import type { ApiBook } from '#config/types'
import {
	ApiGenreSchema,
	ApiGoodreadsSchema,
	ApiRatingDistributionSchema,
	ApiRatingsSchema
} from '#config/types'

export type BookDefaultedField =
	| 'description'
	| 'summary'
	| 'isbn'
	| 'narrators'
	| 'runtimeLengthMin'
	| 'literatureType'

/** The series fields a persistence path may clear on explicit removal. */
export const SERIES_FIELDS = ['seriesPrimary', 'seriesSecondary'] as const

const storedGenresSchema = ApiGenreSchema.array()
const optionalRatingSchemas = {
	goodreads: ApiGoodreadsSchema,
	performanceDistribution: ApiRatingDistributionSchema,
	storyDistribution: ApiRatingDistributionSchema
} as const

/** Whether a stored genre list is safe to retain as genre evidence. */
export function isValidStoredGenres(value: unknown): value is NonNullable<ApiBook['genres']> {
	return storedGenresSchema.safeParse(value).success
}

export interface EffectiveWrite {
	/** The complete book to $set (stored values present for evidence-free fields). */
	book: ApiBook
	/** Keys to $unset (series removals and malformed stored genre repairs). */
	unset: string[]
}

/** Per-field explicit series-removal evidence from the observation. */
export interface SeriesRemovalEvidence {
	seriesPrimary?: boolean
	seriesSecondary?: boolean
}

/**
 * Build the effective write object for one book update.
 *
 * Retention rules:
 * - `genres`: nonempty incoming genres replace stored; empty incoming
 *   keeps schema-valid stored genres, or repairs malformed stored genres
 *   with the incoming empty list; a silent incoming book unsets malformed
 *   stored genres.
 * - `tags`: key present replaces (including explicit `[]`); key absent
 *   keeps stored.
 * - `ratings`: incoming present retains only schema-valid stored optional
 *   blocks (Goodreads, performance, and story distributions) for omitted
 *   sub-fields; incoming absent keeps schema-valid stored blocks and drops
 *   malformed ones. A malformed stored ratings parent is unset.
 * - `rating`: incoming omitted keeps stored; incoming present replaces.
 * - `seriesPrimary`/`seriesSecondary`: a field with explicit removal
 *   evidence is deleted and listed in `unset`; a field without removal
 *   evidence keeps its stored value when the incoming book is silent,
 *   and a value-declared incoming series replaces.
 */
export function buildEffectiveWrite(
	stored: ApiBook | null | undefined,
	incoming: ApiBook,
	seriesRemoval: SeriesRemovalEvidence,
	defaultedFields?: readonly BookDefaultedField[]
): EffectiveWrite {
	// On insert, retain the defaults needed for the public book shape.
	const defined: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(incoming)) {
		if (value === undefined) continue
		if (stored && defaultedFields?.includes(key as BookDefaultedField)) continue
		defined[key] = value
	}
	const effective: Record<string, unknown> = {
		...(stored as unknown as Record<string, unknown> | undefined),
		...defined
	}
	const unset: string[] = []
	const storedGenres = stored?.genres

	// Genres: empty/absent incoming keeps valid stored genres. A stored `[]` is a
	// real key the database retains, so it stays in the projection (an
	// equal-object short-circuit can't diverge from the row) — only a
	// stored row without the key drops it. Malformed stored genres are not
	// retention evidence: an incoming empty list repairs them, and a silent
	// incoming book unsets them.
	if (Array.isArray(defined.genres) && defined.genres.length === 0) {
		if (isValidStoredGenres(storedGenres)) effective.genres = storedGenres
		else if (storedGenres === undefined) delete effective.genres
		else effective.genres = defined.genres
	} else if (
		defined.genres === undefined &&
		storedGenres !== undefined &&
		!isValidStoredGenres(storedGenres)
	) {
		if ('genres' in effective) unset.push('genres')
		delete effective.genres
	}

	// Ratings: incoming without a sub-field keeps the stored value for
	// that sub-field. The dotted-path write in `PaprAudibleBookHelper`
	// preserves stored `performanceDistribution`, `storyDistribution`,
	// and `goodreads` when the incoming ratings omit them, so the
	// effective write must carry them forward too — otherwise an
	// identical refresh compares unequal and rewrites the same values.
	// Only schema-valid stored blocks are retained; malformed legacy values
	// must not poison an otherwise valid incoming ratings object.
	const storedRatingsValue = stored?.ratings
	const storedRatings =
		storedRatingsValue &&
		typeof storedRatingsValue === 'object' &&
		!Array.isArray(storedRatingsValue)
			? (storedRatingsValue as Record<string, unknown>)
			: undefined
	if (defined.ratings !== undefined) {
		const incomingRatings = defined.ratings as Record<string, unknown>
		if (storedRatings) {
			const retained: Record<string, unknown> = {}
			for (const field of ['goodreads', 'performanceDistribution', 'storyDistribution'] as const) {
				const storedValue = storedRatings[field]
				if (
					incomingRatings[field] === undefined &&
					storedValue !== undefined &&
					optionalRatingSchemas[field].safeParse(storedValue).success
				) {
					retained[field] = storedValue
				}
			}
			if (Object.keys(retained).length > 0) {
				effective.ratings = { ...incomingRatings, ...retained }
			}
		}
	} else if (storedRatings) {
		const sanitized: Record<string, unknown> = { ...storedRatings }
		let changed = false
		for (const field of ['goodreads', 'performanceDistribution', 'storyDistribution'] as const) {
			const storedValue = sanitized[field]
			if (
				storedValue !== undefined &&
				!optionalRatingSchemas[field].safeParse(storedValue).success
			) {
				delete sanitized[field]
				changed = true
			}
		}
		if (ApiRatingsSchema.safeParse(sanitized).success) {
			if (changed) effective.ratings = sanitized
		} else {
			if ('ratings' in effective) unset.push('ratings')
			delete effective.ratings
		}
	} else if (storedRatingsValue !== undefined) {
		if ('ratings' in effective) unset.push('ratings')
		delete effective.ratings
	}

	// Series: per-field explicit removal evidence deletes and unsets only
	// the removed keys; a value-declared series coexists with an absent
	// sibling.
	for (const field of SERIES_FIELDS) {
		if (seriesRemoval[field]) {
			if (field in effective) unset.push(field)
			delete effective[field]
		}
	}

	return { book: effective as unknown as ApiBook, unset }
}

/**
 * The evidence-only write for `PaprAudibleBookHelper.update()`: the incoming
 * book's own defined values, with no stored-retained merge. Fields the
 * incoming book has no evidence for (stored genres on a genre-less refresh,
 * stored Goodreads, stored series, and any stored-only field) are omitted so
 * MongoDB leaves them untouched instead of restoring them from the caller's
 * snapshot — closing the read/merge/write race a full effective write
 * re-introduced. An empty/absent incoming genres list carries no genre
 * evidence, so it is omitted (never nukes stored genres).
 */
export function buildEvidenceOnlyWrite(
	incoming: ApiBook,
	defaultedFields?: readonly BookDefaultedField[]
): Record<string, unknown> {
	const write: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(incoming)) {
		if (value === undefined || defaultedFields?.includes(key as BookDefaultedField)) continue
		if (key === 'genres' && !(Array.isArray(value) && value.length > 0)) continue
		write[key] = value
	}
	return write
}
