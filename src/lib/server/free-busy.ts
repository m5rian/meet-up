/**
 * Free/busy computation for the heatmap.
 *
 * Availability is everything-free-by-default: a user is busy only where they
 * have an unavailable source. A user's final busy intervals for an event are
 * the union of their sleep window, calendar blocks, and custom unavailability:
 *
 *   busy = sleep_window ∪ calendar_blocks ∪ manual_busy_blocks
 *
 * Any overlap between a busy block and a time range blocks that range; gaps
 * between blocks are assumed free. The manual "free" override was retired.
 */
import type { CalendarDate, TimeOfDay, UtcTimestamp } from './time';
import { addDays, expandDailyWindow, localToUtc } from './time';

/** A busy/free interval in absolute UTC. */
export interface UtcInterval {
	start_ts: UtcTimestamp;
	end_ts: UtcTimestamp;
}

/** A user's availability inputs for a single event. */
export interface AvailabilityInput {
	/** The user's recurring daily sleep window, or null if unset. */
	sleep: { start: TimeOfDay; end: TimeOfDay } | null;
	/** The user's IANA time zone id (used to expand the sleep window). */
	tz_id: string;
	/** Busy intervals from the user's calendar. */
	calendar_blocks: UtcInterval[];
	/** Manual busy overrides (busy: 1). */
	manual_busy: UtcInterval[];
	/** Manual free overrides (busy: 0). */
	manual_free: UtcInterval[];
}

/**
 * Expand the user's sleep window into UTC intervals for each day in the event's
 * date range (inclusive), using the DST-aware expansion in `expandDailyWindow`.
 *
 * Expansion starts one day before the range so that the first day's early-morning
 * sleep (the tail of the night that began before the range) is included.
 */
export function expandSleepWindow(
	sleep: { start: TimeOfDay; end: TimeOfDay },
	tzId: string,
	dateRangeStart: CalendarDate,
	dateRangeEnd: CalendarDate
): UtcInterval[] {
	const out: UtcInterval[] = [];
	let date = addDays(dateRangeStart, -1);
	while (date <= dateRangeEnd) {
		const { start_ts, end_ts } = expandDailyWindow(date, sleep.start, sleep.end, tzId);
		out.push({ start_ts, end_ts });
		date = addDays(date, 1);
	}
	return out;
}

/** True when interval `a` overlaps interval `b` (inclusive of touching edges). */
export function overlaps(a: UtcInterval, b: UtcInterval): boolean {
	return a.start_ts < b.end_ts && b.start_ts < a.end_ts;
}

/**
 * Compute a user's final busy intervals for an event, given the availability
 * inputs and the event's date range. Returns the merged busy intervals.
 *
 * Availability is everything-free-by-default, so busy is simply the union of
 * the sleep window, calendar blocks, and custom unavailability (manual_busy).
 * The `manual_free` field is retired and always ignored.
 */
export function computeBusyIntervals(
	input: AvailabilityInput,
	dateRangeStart: CalendarDate,
	dateRangeEnd: CalendarDate
): UtcInterval[] {
	const sleepBlocks =
		input.sleep && input.tz_id
			? expandSleepWindow(input.sleep, input.tz_id, dateRangeStart, dateRangeEnd)
			: [];

	const busySources: UtcInterval[] = [
		...sleepBlocks,
		...input.calendar_blocks,
		...input.manual_busy
	];

	return mergeIntervals(busySources);
}

/** Merge a list of (possibly overlapping) intervals into a sorted, disjoint list. */
export function mergeIntervals(intervals: UtcInterval[]): UtcInterval[] {
	const sorted = [...intervals].sort((a, b) =>
		a.start_ts < b.start_ts ? -1 : a.start_ts > b.start_ts ? 1 : 0
	);
	const out: UtcInterval[] = [];
	for (const iv of sorted) {
		const last = out[out.length - 1];
		if (out.length > 0 && iv.start_ts <= last.end_ts) {
			if (iv.end_ts > last.end_ts) last.end_ts = iv.end_ts;
		} else {
			out.push({ ...iv });
		}
	}
	return out;
}

/** True when the given interval overlaps any busy block. */
export function isBusyAt(interval: UtcInterval, busyBlocks: UtcInterval[]): boolean {
	return busyBlocks.some((b) => overlaps(b, interval));
}

/**
 * Convert a local wall-clock time on a date to a UTC timestamp, re-exported for
 * callers that build grid cells.
 */
export { localToUtc };
