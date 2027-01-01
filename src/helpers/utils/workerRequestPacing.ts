import { type AxiosRequestConfig, type AxiosResponse, CanceledError } from 'axios'
import { AsyncLocalStorage } from 'node:async_hooks'
import pLimit from 'p-limit'

import pooledAxios from '#helpers/utils/connectionPool'
import sleep from '#helpers/utils/sleep'

type PacedGet = (url: string, options: AxiosRequestConfig) => Promise<AxiosResponse>

/** Only requests descended from a worker job share its budget. */
export const workerRequestPacing = new AsyncLocalStorage<PacedGet>()

export function createRequestPacer(
	requestsPerSecond: number,
	now = () => performance.now(),
	wait = sleep
): PacedGet {
	const interval = 1000 / requestsPerSecond
	const admit = pLimit(1)
	let nextStart = 0
	return (url, options) => {
		const { promise, resolve, reject } = Promise.withResolvers<AxiosResponse>()
		admit(async () => {
			while (!options.signal?.aborted) {
				const current = now()
				if (current >= nextStart) {
					// Space actual starts, not reserved slots. Late timers must not cause bursts.
					nextStart = current + interval
					// Release admission without waiting for the HTTP response.
					resolve(pooledAxios.get(url, options))
					return
				}
				await wait(Math.ceil(nextStart - current))
			}
			throw new CanceledError()
		}).catch(reject)
		return promise
	}
}
