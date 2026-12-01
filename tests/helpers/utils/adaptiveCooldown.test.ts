import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'

const mockSleep = mock<(ms: number) => Promise<void>>()
mock.module('#helpers/utils/sleep', () => ({ default: mockSleep }))

import {
	getConsecutiveRateLimited,
	getCooldownMs,
	registerRateLimited,
	registerSuccess,
	resetCooldown,
	setCooldownLogger,
	sleepCooldown
} from '#helpers/utils/adaptiveCooldown'

// The singleton is process-global; every test starts from a clean slate.
afterEach(() => {
	resetCooldown()
})

describe('adaptiveCooldown', () => {
	test('starts with no cooldown and no pressure', () => {
		expect(getCooldownMs()).toBe(0)
		expect(getConsecutiveRateLimited()).toBe(0)
	})

	test('first rate limit raises cooldown to the 2m base', () => {
		const cooldown = registerRateLimited()
		expect(cooldown).toBe(120_000)
		expect(getCooldownMs()).toBe(120_000)
		expect(getConsecutiveRateLimited()).toBe(1)
	})

	test('consecutive rate limits double the cooldown up to the 2h cap', () => {
		expect(registerRateLimited()).toBe(120_000)
		expect(registerRateLimited()).toBe(240_000)
		expect(registerRateLimited()).toBe(480_000)
		expect(registerRateLimited()).toBe(960_000)
		// Steps 1-6 are 120k..3.84M, all under the 7.2M ceiling; the clamp
		// first binds at step 7 (7.68M → 7.2M) and stays pinned after.
		expect(registerRateLimited()).toBe(1_920_000)
		expect(registerRateLimited()).toBe(3_840_000)
		expect(registerRateLimited()).toBe(7_200_000)
		expect(registerRateLimited()).toBe(7_200_000)
	})

	test('Retry-After hint larger than the ladder raises the cooldown', () => {
		const cooldown = registerRateLimited(120_000)
		expect(cooldown).toBe(120_000)
	})

	test('Retry-After hint smaller than the ladder is ignored', () => {
		const cooldown = registerRateLimited(5_000)
		expect(cooldown).toBe(120_000)
	})

	test('a headerless rate-limit never shortens an outstanding Retry-After cooldown', () => {
		// 10-minute Retry-After sets the floor; a later 503 without a header
		// computes base (120s) and must NOT drop below the outstanding 600s.
		expect(registerRateLimited(600_000)).toBe(600_000)
		expect(registerRateLimited()).toBe(600_000)
		// ...and only a genuine success relaxes it.
		expect(registerSuccess()).toBe(300_000)
	})

	test('success halves the cooldown and resets the ladder position', () => {
		registerRateLimited()
		registerRateLimited()
		expect(registerRateLimited()).toBe(480_000)
		expect(registerSuccess()).toBe(240_000)
		// Ladder restarts from base after the counter reset — not 240s.
		expect(registerRateLimited()).toBe(120_000)
	})

	test('repeated successes decay to zero', () => {
		registerRateLimited()
		registerRateLimited()
		// Two 503s → 240_000; first success halves it to 120_000.
		expect(registerSuccess()).toBe(120_000)
		expect(registerSuccess()).toBe(60_000)
		expect(registerSuccess()).toBe(30_000)
		// Each further success halves again toward zero.
		expect(registerSuccess()).toBe(15_000)
		expect(registerSuccess()).toBe(7_500)
		expect(registerSuccess()).toBe(3_750)
		expect(registerSuccess()).toBe(1_875)
		expect(registerSuccess()).toBe(937)
		expect(registerSuccess()).toBe(468)
		expect(registerSuccess()).toBe(234)
		expect(registerSuccess()).toBe(117)
		expect(registerSuccess()).toBe(58)
		expect(registerSuccess()).toBe(29)
		expect(registerSuccess()).toBe(14)
		expect(registerSuccess()).toBe(7)
		expect(registerSuccess()).toBe(3)
		expect(registerSuccess()).toBe(1)
		expect(registerSuccess()).toBe(0)
	})

	test('sleepCooldown resolves immediately with no pressure', async () => {
		const start = Date.now()
		await sleepCooldown()
		expect(Date.now() - start).toBeLessThan(50)
	})

	test('notifier fires when the cooldown grows', () => {
		const messages: string[] = []
		setCooldownLogger((message) => messages.push(message))
		registerRateLimited()
		expect(messages).toHaveLength(1)
		expect(messages[0]).toContain('120s')
	})

	test('notifier does not fire when the cooldown is held flat', () => {
		// A headerless rate-limit inside a long streak repeats the outstanding
		// cooldown; the guard must not log a fresh growth event.
		const messages: string[] = []
		setCooldownLogger((message) => messages.push(message))
		// 10-minute Retry-After sets the floor and logs one growth.
		registerRateLimited(600_000)
		expect(messages).toHaveLength(1)
		// A headerless 503 computes base (120s) < 600s, so the cooldown is
		// held flat — no second growth event.
		registerRateLimited()
		expect(getCooldownMs()).toBe(600_000)
		expect(messages).toHaveLength(1)
	})

	test('notifier is cleared by resetCooldown', () => {
		const messages: string[] = []
		setCooldownLogger((message) => messages.push(message))
		resetCooldown()
		registerRateLimited()
		expect(messages).toHaveLength(0)
	})
})

describe('adaptiveCooldown deadline', () => {
	const cap = 7_200_000
	let now: number
	let wakes: Array<() => void>

	beforeEach(() => {
		now = 0
		wakes = []
		spyOn(performance, 'now').mockImplementation(() => now)
		mockSleep.mockReset()
		mockSleep.mockImplementation(() => {
			const timer = Promise.withResolvers<void>()
			wakes.push(timer.resolve)
			return timer.promise
		})
	})

	afterEach(() => mock.restore())

	test('does not wait again after an elapsed cooldown without a new signal', async () => {
		registerRateLimited(cap)
		const first = sleepCooldown()
		expect(mockSleep).toHaveBeenCalledWith(cap)
		now = cap
		wakes[0]()
		await first

		const later = [sleepCooldown(), sleepCooldown()]
		expect(mockSleep).toHaveBeenCalledTimes(1)
		await Promise.all(later)
	})

	test('a late waiter sleeps only the time left in the shared cooldown', async () => {
		registerRateLimited()
		const messages: string[] = []
		setCooldownLogger((message) => messages.push(message))
		const early = sleepCooldown()
		now = 60_000
		const late = sleepCooldown()
		expect(mockSleep.mock.calls).toEqual([[120_000], [60_000]])
		expect(messages).toEqual(['Waiting 120s for upstream cooldown'])

		now = 120_000
		wakes.forEach((wake) => wake())
		await Promise.all([early, late])
	})

	test('a new throttle at the cap extends and reports an existing wait', async () => {
		registerRateLimited(cap)
		const messages: string[] = []
		setCooldownLogger((message) => messages.push(message))
		const waiting = sleepCooldown()
		now = 60_000
		registerRateLimited()

		now = cap
		wakes[0]()
		await Promise.resolve()
		expect(mockSleep.mock.calls).toEqual([[cap], [60_000]])
		expect(messages).toEqual([
			'Waiting 7200s for upstream cooldown',
			'Waiting 60s for upstream cooldown'
		])

		now += 60_000
		wakes[1]()
		await waiting
	})

	test('a concurrent success cannot shorten an outstanding Retry-After', async () => {
		registerRateLimited(900_000)
		now = 60_000
		registerSuccess()
		const waiting = sleepCooldown()
		expect(mockSleep.mock.calls).toEqual([[840_000]])

		now = 900_000
		wakes[0]()
		await waiting
	})
})
