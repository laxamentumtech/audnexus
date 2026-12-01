import type { FastifyRedis } from '@fastify/redis'
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { ObjectId } from 'mongodb'
import { setImmediate } from 'node:timers/promises'

import { resetPerformanceConfig, setPerformanceConfig } from '#config/performance'
import UpdateScheduler from '#helpers/utils/UpdateScheduler'
import { createMockLogger } from '#tests/setup/mockLogger'
import { createTestPerformanceConfig } from '#tests/setup/performanceConfig'

const mockAuthorFind = mock()
const mockAuthorUpdateOne = mock()
const mockAuthorHandler = mock()

mock.module('#config/models/Author', () => ({
	default: { find: mockAuthorFind, updateOne: mockAuthorUpdateOne }
}))

const cachedAuthors = new Set<string>()

mock.module('#helpers/routes/AuthorShowHelper', () => ({
	default: class AuthorShowHelper {
		handler = mockAuthorHandler
		fetchedFreshData: boolean
		persisted = true

		constructor(asin: string) {
			this.fetchedFreshData = !cachedAuthors.has(asin)
		}
	}
}))

// Cooldown is process-global and sleeps real time; stub it so the parallel
// pacing test asserts calls without waiting.
const mockSleepCooldown = mock()
const mockRegisterSuccess = mock()

mock.module('#helpers/utils/adaptiveCooldown', () => ({
	sleepCooldown: mockSleepCooldown,
	registerSuccess: mockRegisterSuccess
}))

const mockJitteredSleep = mock()

mock.module('#helpers/utils/jitteredSleep', () => ({ jitteredSleep: mockJitteredSleep }))

mock.module('@fastify/redis', () => ({}))

type MockContext = {
	client: FastifyRedis
}

const createMockContext = (): MockContext => ({
	client: {
		get: mock(),
		set: mock(),
		del: mock(),
		ping: mock(),
		expire: mock()
	}
})

let idCounter = 0
const makeStaleDoc = (asin: string, region: string) => ({
	_id: new ObjectId(`5d00000000000000000000${(idCounter++).toString(16).padStart(2, '0')}`),
	asin,
	region,
	updatedAt: new Date('2020-01-01T00:00:00.000Z')
})

describe('UpdateScheduler parallel processing', () => {
	let helper: UpdateScheduler

	beforeEach(() => {
		const ctx = createMockContext()
		const mockLogger = createMockLogger()
		helper = new UpdateScheduler(ctx.client, mockLogger)
		resetPerformanceConfig()
		mockAuthorFind.mockReset()
		mockAuthorFind.mockResolvedValue([])
		mockAuthorUpdateOne.mockReset()
		mockAuthorUpdateOne.mockResolvedValue({ acknowledged: true })
		mockAuthorHandler.mockReset()
		mockSleepCooldown.mockReset()
		mockSleepCooldown.mockResolvedValue(undefined)
		mockRegisterSuccess.mockReset()
		mockJitteredSleep.mockReset()
		mockJitteredSleep.mockResolvedValue(undefined)
		cachedAuthors.clear()
	})

	afterEach(() => {
		resetPerformanceConfig()
		mock.restore()
	})

	afterAll(() => {
		mock.restore()
	})

	it('caps per-region concurrency at 5', async () => {
		setPerformanceConfig(
			createTestPerformanceConfig({
				USE_PARALLEL_SCHEDULER: true,
				SCHEDULER_CONCURRENCY: 10
			})
		)

		const authors = Array.from({ length: 12 }, (_, index) => makeStaleDoc(`A${index}`, 'us'))

		mockAuthorFind.mockResolvedValueOnce(authors).mockResolvedValueOnce([])

		let concurrentCount = 0
		let maxConcurrent = 0
		mockAuthorHandler.mockImplementation(async () => {
			concurrentCount++
			maxConcurrent = Math.max(maxConcurrent, concurrentCount)
			await new Promise((resolve) => setTimeout(resolve, 10))
			concurrentCount--
			return undefined
		})

		await expect(helper.updateAuthors()).resolves.toMatchObject({ total: 12, updated: 12 })

		expect(maxConcurrent).toBeLessThanOrEqual(5)
	})

	it('respects overall concurrency across regions', async () => {
		setPerformanceConfig(
			createTestPerformanceConfig({
				USE_PARALLEL_SCHEDULER: true,
				SCHEDULER_CONCURRENCY: 5
			})
		)

		const authors = [
			makeStaleDoc('A1', 'us'),
			makeStaleDoc('A2', 'us'),
			makeStaleDoc('A3', 'us'),
			makeStaleDoc('B1', 'uk'),
			makeStaleDoc('B2', 'uk'),
			makeStaleDoc('B3', 'uk')
		]

		mockAuthorFind.mockResolvedValueOnce(authors).mockResolvedValueOnce([])

		let concurrentCount = 0
		let maxConcurrent = 0
		mockAuthorHandler.mockImplementation(async () => {
			concurrentCount++
			maxConcurrent = Math.max(maxConcurrent, concurrentCount)
			await new Promise((resolve) => setTimeout(resolve, 10))
			concurrentCount--
			return undefined
		})

		await expect(helper.updateAuthors()).resolves.toMatchObject({ total: 6, updated: 6 })

		expect(maxConcurrent).toBeLessThanOrEqual(5)
	})

	it('continues processing when one item fails', async () => {
		setPerformanceConfig(
			createTestPerformanceConfig({
				USE_PARALLEL_SCHEDULER: true,
				SCHEDULER_CONCURRENCY: 5
			})
		)

		const authors = [makeStaleDoc('A1', 'us'), makeStaleDoc('A2', 'us'), makeStaleDoc('A3', 'us')]

		mockAuthorFind.mockResolvedValueOnce(authors).mockResolvedValueOnce([])
		mockAuthorHandler
			.mockRejectedValueOnce(new Error('fail'))
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(undefined)

		await expect(helper.updateAuthors()).resolves.toMatchObject({ total: 3, failures: 1 })

		expect(mockAuthorHandler).toHaveBeenCalledTimes(3)
	})

	it('staggers starts across regions without waiting for the previous request to finish', async () => {
		setPerformanceConfig(
			createTestPerformanceConfig({ USE_PARALLEL_SCHEDULER: true, SCHEDULER_CONCURRENCY: 2 })
		)
		mockAuthorFind
			.mockResolvedValueOnce([makeStaleDoc('A1', 'us'), makeStaleDoc('A2', 'uk')])
			.mockResolvedValueOnce([])
		const first = Promise.withResolvers<void>()
		const jitterElapsed = Promise.withResolvers<void>()
		mockJitteredSleep.mockImplementationOnce(() => jitterElapsed.promise)
		mockAuthorHandler.mockImplementationOnce(() => first.promise).mockResolvedValueOnce(undefined)

		const pass = helper.updateAuthors()
		try {
			await setImmediate()
			expect(mockJitteredSleep).toHaveBeenCalledTimes(1)
			expect(mockAuthorHandler).toHaveBeenCalledTimes(1)
			expect(mockSleepCooldown).toHaveBeenCalledTimes(1)
			jitterElapsed.resolve()
			await setImmediate()
			expect(mockAuthorHandler).toHaveBeenCalledTimes(2)
			expect(mockSleepCooldown).toHaveBeenCalledTimes(2)
		} finally {
			first.resolve()
			jitterElapsed.resolve()
			await pass
		}
		await expect(pass).resolves.toMatchObject({ total: 2, updated: 2 })
	})

	it('checks the cooldown before requests and decays only on fresh fetches', async () => {
		setPerformanceConfig(
			createTestPerformanceConfig({
				USE_PARALLEL_SCHEDULER: true,
				SCHEDULER_CONCURRENCY: 5,
				JITTER_MS: { min: 0, max: 0 }
			})
		)

		const authors = [makeStaleDoc('A1', 'us'), makeStaleDoc('A2', 'us'), makeStaleDoc('A3', 'us')]

		mockAuthorFind.mockResolvedValueOnce(authors).mockResolvedValueOnce([])
		// A2 returns stored data (fetchedFreshData stays false on that call);
		// A3 rejects (for example, on an upstream 503). All three must check
		// the cooldown before starting. Cached data and failures do not count
		// as fresh fetches.
		cachedAuthors.add('A2')
		mockAuthorHandler
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error('upstream 503'))

		await helper.updateAuthors()

		expect(mockSleepCooldown).toHaveBeenCalledTimes(3)
		expect(mockRegisterSuccess).toHaveBeenCalledTimes(1)
	})
})
