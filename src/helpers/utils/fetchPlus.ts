import { AxiosError, AxiosRequestConfig, AxiosResponse, CanceledError } from 'axios'

import { registerRateLimited } from '#helpers/utils/adaptiveCooldown'
import pooledAxios from '#helpers/utils/connectionPool'
import sleep from '#helpers/utils/sleep'
import { isUpstreamGoneRedirect, UpstreamGoneError } from '#helpers/utils/upstreamGone'
import { workerRequestPacing } from '#helpers/utils/workerRequestPacing'

const MAX_BACKOFF_MS = 8000

// HTTP statuses that warrant retry with exponential backoff + jitter.
// 429/503/504 are upstream rate-limit signals (Audible throttles with 503).
// Static literal lookup per project style (Record over Set for fixed keys).
const TRANSIENT_STATUSES: Record<number, true> = { 429: true, 503: true, 504: true }

/** Convert a rate-limit response's Retry-After header to milliseconds, or
 * undefined when absent/unparseable. Accepts delay-seconds and HTTP-date. */
function retryAfterToMs(error: AxiosError): number | undefined {
	const retryAfter = error.response?.headers?.['retry-after']
	if (!retryAfter || typeof retryAfter !== 'string') return undefined
	if (/^\d+$/.test(retryAfter)) {
		const seconds = parseInt(retryAfter, 10)
		return seconds >= 0 ? seconds * 1000 : undefined
	}
	const parsedDate = new Date(retryAfter)
	if (isNaN(parsedDate.getTime())) return undefined
	const delay = parsedDate.getTime() - Date.now()
	return delay > 0 ? delay : undefined
}

/**
 * Calculates the delay for retry attempts with exponential backoff.
 * 429/503/504 are upstream rate-limit signals (Audible throttles with 503);
 * Retry-After is honored on all of them when present, else exponential
 * backoff from 1s doubling per retry (capped at 8s).
 * Each rate-limit response also raises the process-wide adaptive cooldown
 * consumed by batch loops between items.
 * @param {number} retries The current retry count
 * @param {AxiosError} error The axios error response
 * @returns {number} The delay in milliseconds
 */
function calculateRetryDelay(retries: number, error: AxiosError): number {
	// Honor Retry-After for any rate-limit status (delay-in-seconds or
	// HTTP-date, shared with registerRateLimited via retryAfterToMs); a
	// header-hinted window longer than MAX_BACKOFF_MS still clamps to the
	// per-retry cap.
	const retryAfterMs = retryAfterToMs(error)
	if (retryAfterMs !== undefined) {
		return Math.min(retryAfterMs, MAX_BACKOFF_MS)
	}

	// Exponential backoff (no Retry-After): 1s, 2s, 4s, capped at 8s
	return Math.min(1000 * Math.pow(2, retries), MAX_BACKOFF_MS)
}

/**
 * Fetches a url with axios and retries 3 additional times on non-200 status
 * Uses connection pooling for improved performance.
 * Implements exponential backoff for 429 (Too Many Requests) responses,
 * respecting Retry-After header when present.
 * @param {string} url The url to fetch
 * @param {object} options The options to pass to axios (default: {})
 * @param {number} retries The number of retries to start from (default: 0)
 * @returns {Promise<AxiosResponse>} the response from the request
 */
function fetchPlus(
	url: string,
	options: AxiosRequestConfig = {},
	retries = 0
): Promise<AxiosResponse> {
	// An aborted caller has abandoned the request: reject immediately,
	// WITHOUT registering the abort as an upstream rate-limit signal — a
	// deadline-expired batch item must not touch the shared adaptive
	// cooldown after its per-book fallback has started.
	if (options.signal?.aborted) {
		// `AxiosRequestConfig.signal` is a `GenericAbortSignal` (`aborted`
		// only, no `reason`), so the rejection is the same shape axios
		// itself produces for a canceled request.
		return Promise.reject(new CanceledError())
	}
	return new Promise((resolve, reject) => {
		const pacedGet = workerRequestPacing.getStore()
		const request = pacedGet ? pacedGet(url, options) : pooledAxios.get(url, options)
		request
			.then((response: AxiosResponse) => {
				if (response.status === 200) {
					// No cooldown decay here: a bare 200 is not proof the response
					// was usable — Audible's region-unavailable refusals are
					// 200-valued, and decaying on them kept knocking on a closed
					// window all night (2026-10-06/07 soak). Decay happens at the
					// item level, where the consumer knows the data was real.
					resolve(response)
				} else {
					reject(response)
				}
			})
			.catch(async (reason: AxiosError) => {
				// The caller aborted while the request was in flight (axios
				// rejects with `ERR_CANCELED` and no response): reject it the
				// same way, without counting it as a transient upstream
				// signal or retrying an abandoned request.
				if (options.signal?.aborted || reason.code === 'ERR_CANCELED') {
					reject(reason)
					return
				}
				const status = reason.response?.status
				// Audible answers a dead deep link with 301 → /search?advsearchKeywords= → 503.
				// That is terminal, not throttling: retrying burns 1s+2s+4s and, worse,
				// registerRateLimited() rides the process-wide cooldown to its 2h ceiling.
				// axios (1.13.5) exposes the post-redirect URL on error.response.request.res.
				const responseUrl = (
					reason.response?.request as { res?: { responseUrl?: string } } | undefined
				)?.res?.responseUrl
				if (isUpstreamGoneRedirect(responseUrl)) {
					reject(new UpstreamGoneError(responseUrl as string))
					return
				}
				if (status && TRANSIENT_STATUSES[status]) {
					// Rate-limit signal: raise the process-wide adaptive cooldown.
					// Retry-After hints feed both the retry delay and the cooldown.
					registerRateLimited(retryAfterToMs(reason))
				}
				// Deterministic client errors (4xx other than 429/408) are
				// never fixed by retrying: reject immediately so callers can
				// react (e.g. drop a rejected response group) without backoff
				// delay. 408 (Request Timeout) is transient and stays on the
				// retry path.
				if (status && status >= 400 && status < 500 && status !== 429 && status !== 408) {
					reject(reason.response)
					return
				}
				if (retries < 3) {
					// Transient (429/503/504) responses back off before retrying.
					if (status && TRANSIENT_STATUSES[status]) {
						const delay = calculateRetryDelay(retries, reason)
						// 429 keeps the exact Retry-After/backoff delay (asserted in tests);
						// 503/504 add bounded jitter (up to 250ms) to spread retries.
						const finalDelay = status === 429 ? delay : delay + Math.floor(Math.random() * 250)
						await sleep(finalDelay)
					}

					fetchPlus(url, options, retries + 1)
						.then(resolve)
						.catch(reject)
				} else {
					reject(reason.response)
				}
			})
	})
}

export default fetchPlus
