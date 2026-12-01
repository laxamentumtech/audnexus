import sleep from '#helpers/utils/sleep'

/**
 * Process-wide adaptive cooldown against upstream rate limiting.
 *
 * Audible signals rate limiting with 503 (and occasionally 429). Measured on
 * the dev stack: sustained request velocity keeps the per-IP window closed,
 * and the window is on the order of minutes — a fixed 1-8s retry ladder
 * grinds against it forever. This module grows an inter-item cooldown
 * exponentially while rate-limited and decays it on success, so a closed
 * window is met with progressively longer waits instead of a constant
 * hammering cadence.
 *
 * State is deliberately process-global: every HTTP fetch in the worker
 * (scheduler walk, backfill) shares one upstream reputation per IP, so a
 * 503 seen by any request must raise the bar for all of them.
 *
 * Registration happens inside fetchPlus (the single choke point for upstream
 * HTTP). Batch loops use sleepCooldown() to honor the active deadline.
 */
const DEFAULT_BASE_MS = 120_000
const DEFAULT_MAX_MS = 7_200_000

/** Ladder base: first consecutive rate-limit response waits this long.
 * 2 minutes — the soak of 2026-10-06/07 showed sub-minute waits never
 * cleared the wall (it stayed closed through 19h of 30s-240s knock cycles). */
export const RATE_LIMIT_COOLDOWN_BASE_MS = parsePositiveEnv(
	process.env.RATE_LIMIT_COOLDOWN_BASE_MS,
	DEFAULT_BASE_MS
)
/** Ladder ceiling: 2 hours. The dev stack's compose can set this higher via
 * env; the point of the ceiling is bounding a pathological upstream, not
 * tuning the sweet spot. */
export const RATE_LIMIT_COOLDOWN_MAX_MS = parsePositiveEnv(
	process.env.RATE_LIMIT_COOLDOWN_MAX_MS,
	DEFAULT_MAX_MS
)

function parsePositiveEnv(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback
	const parsed = Number(raw)
	if (Number.isNaN(parsed) || !Number.isFinite(parsed) || parsed <= 0) return fallback
	return parsed
}

let consecutiveRateLimited = 0
let cooldownMs = 0
/** Highest penalty in the current streak. A weaker signal cannot lower it. */
let streakMs = 0
// The wait expires independently of the ladder, which only resets on success.
let notBefore = 0
let reportedDeadline = 0

/** Optional logger for penalty changes and waits. */
let notify: ((message: string) => void) | null = null

export function setCooldownLogger(notifyFn: (message: string) => void): void {
	notify = notifyFn
}

/**
 * Record a rate-limit response (429/503/504). Each consecutive one doubles
 * the inter-item cooldown: base, 2×base, 4×base, … capped at max. A response
 * that carries Retry-After can raise the penalty up to the cap. A smaller
 * penalty never shortens an existing deadline.
 * @returns the current penalty in milliseconds
 */
export function registerRateLimited(retryAfterMs?: number): number {
	consecutiveRateLimited += 1
	const grown = RATE_LIMIT_COOLDOWN_BASE_MS * 2 ** (consecutiveRateLimited - 1)
	const candidate =
		retryAfterMs && retryAfterMs > grown
			? Math.min(retryAfterMs, RATE_LIMIT_COOLDOWN_MAX_MS)
			: Math.min(grown, RATE_LIMIT_COOLDOWN_MAX_MS)
	// Within a streak the cooldown only ever grows — it holds the highest
	// value seen so far in this consecutive run, so a weaker signal cannot
	// pull it down.
	streakMs = Math.max(streakMs, candidate)
	const previousMs = cooldownMs
	cooldownMs = streakMs
	// Pace waiting off an absolute not-before instant, not the penalty
	// level: every rate-limit extends the deadline (including one that
	// holds the ladder at cap), and never shortens an outstanding one.
	notBefore = Math.max(notBefore, performance.now() + cooldownMs)
	// Notify only on an actual growth: a headerless 503 inside a long streak
	// repeats the outstanding cooldown and must not log a fresh growth event.
	if (cooldownMs > previousMs) {
		notify?.(`Upstream rate limited; adaptive cooldown now ${Math.round(cooldownMs / 1000)}s`)
	}
	return cooldownMs
}

/**
 * Record a successful (2xx) response. Halve the cooldown and clear the
 * consecutive counter so a single later 503 starts the ladder from base,
 * not from where a long failure streak left it. The not-before deadline is
 * deliberately untouched: a success must not shorten an outstanding
 * deadline (e.g. a pending Retry-After window) — only its expiry does.
 * @returns the new cooldown in milliseconds
 */
export function registerSuccess(): number {
	consecutiveRateLimited = 0
	streakMs = 0
	cooldownMs = Math.floor(cooldownMs / 2)
	return cooldownMs
}

/** The current ladder penalty. It can stay nonzero after the deadline expires. */
export function getCooldownMs(): number {
	return cooldownMs
}

/**
 * Number of consecutive rate-limited responses seen (diagnostics/tests).
 */
export function getConsecutiveRateLimited(): number {
	return consecutiveRateLimited
}

/**
 * Sleep until the shared deadline. Recheck after each wake because another
 * request may have extended it in the meantime.
 */
export async function sleepCooldown(): Promise<void> {
	for (;;) {
		const remaining = notBefore - performance.now()
		if (remaining <= 0) return
		// Report the actual wait once per deadline, even if the penalty stayed at the cap.
		if (notify && reportedDeadline !== notBefore) {
			reportedDeadline = notBefore
			notify(`Waiting ${Math.ceil(remaining / 1000)}s for upstream cooldown`)
		}
		// ceil: a truncating timer must never wake us before the deadline.
		await sleep(Math.ceil(remaining))
	}
}

/** Test hook: zero all state. */
export function resetCooldown(): void {
	consecutiveRateLimited = 0
	cooldownMs = 0
	streakMs = 0
	notBefore = 0
	reportedDeadline = 0
	notify = null
}
