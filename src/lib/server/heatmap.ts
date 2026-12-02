/**
 * Assembles the full heatmap data for an event, in the viewer's local time zone.
 *
 * The heatmap is a continuous timeline (ARCHITECTURE.md §3.3): each day is a
 * 00:00–24:00 column and availability is rendered as a per-minute free count.
 * The grid is participant-centric: days are in the viewer's local time zone,
 * and availability boundaries (from calendars, sleep, and custom unavailability)
 * are exact to the minute.
 */
import { DateTime } from 'luxon';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from './db';
import { calendarBlocks, calendars, events, manualBlocks, participants, users } from './db/schema';
import type {
	AvailabilityLayer,
	AvailabilityRun,
	HeatmapData,
	HeatmapDay,
	ParticipantBusy,
	ParticipantSummary
} from '$lib/types';
import type { CalendarDate, TimeOfDay, UtcTimestamp } from './time';
import { addDays, expandDailyWindow, formatDayLabel, localToUtc } from './time';
import { computeBusyIntervals, mergeIntervals, type UtcInterval } from './free-busy';

/** Colors assigned to each of the viewer's calendars (by creation order). */
const CALENDAR_COLORS = [
	'bg-sky-300',
	'bg-amber-300',
	'bg-emerald-300',
	'bg-fuchsia-300',
	'bg-rose-300',
	'bg-teal-300',
	'bg-violet-300',
	'bg-lime-300'
];
/** Fixed color for the sleep layer in the editing overlay. */
const SLEEP_COLOR = 'bg-slate-400';

export interface EventRow {
	id: string;
	slug: string;
	title: string;
	visibility: 'private' | 'link';
	organizer_id: string;
	tz_id: string;
	date_range_start: CalendarDate;
	date_range_end: CalendarDate;
	finalized_start_ts: string | null;
	finalized_end_ts: string | null;
}

interface ParticipantAvailability {
	participant: ParticipantSummary;
	sleep: { start: TimeOfDay; end: TimeOfDay } | null;
	tz_id: string;
	calendar_blocks: UtcInterval[];
	manual_busy: UtcInterval[];
}

/**
 * Load an event by slug. Returns null when not found.
 */
export function getEventBySlug(slug: string): EventRow | null {
	const row = db.select().from(events).where(eq(events.slug, slug)).get();
	if (!row) return null;
	return {
		id: row.id,
		slug: row.slug,
		title: row.title,
		visibility: row.visibility,
		organizer_id: row.organizer_id,
		tz_id: row.tz_id,
		date_range_start: row.date_range_start,
		date_range_end: row.date_range_end,
		finalized_start_ts: row.finalized_start_ts,
		finalized_end_ts: row.finalized_end_ts
	};
}

/**
 * Load the participants of an event with their availability inputs, plus the
 * current user's participant row (if any).
 */
function loadParticipants(
	eventId: string,
	viewerId: string
): {
	availabilities: ParticipantAvailability[];
	viewerParticipantId: string | null;
	viewerHasOpened: boolean;
} {
	const participantRows = db
		.select({
			id: participants.id,
			event_id: participants.event_id,
			user_id: participants.user_id,
			has_opened: participants.has_opened,
			created_at: participants.created_at
		})
		.from(participants)
		.where(eq(participants.event_id, eventId))
		.all();

	const userIds = participantRows.map((p) => p.user_id);
	const userRows = userIds.length
		? db
				.select({
					id: users.id,
					username: users.username,
					profile_picture: users.profile_picture,
					tz_id: users.tz_id,
					sleep_start: users.sleep_start,
					sleep_end: users.sleep_end
				})
				.from(users)
				.where(inArray(users.id, userIds))
				.all()
		: [];
	const userById = new Map(userRows.map((u) => [u.id, u]));

	const participantIds = participantRows.map((p) => p.id);
	const manualRows = participantIds.length
		? db
				.select({
					participant_id: manualBlocks.participant_id,
					start_ts: manualBlocks.start_ts,
					end_ts: manualBlocks.end_ts,
					busy: manualBlocks.busy
				})
				.from(manualBlocks)
				.where(inArray(manualBlocks.participant_id, participantIds))
				.all()
		: [];
	const manualByParticipant = new Map<string, UtcInterval[]>();
	for (const m of manualRows) {
		// Only busy = 1 (custom unavailability) rows exist; busy = 0 was retired.
		if (!m.busy) continue;
		const list = manualByParticipant.get(m.participant_id) ?? [];
		list.push({ start_ts: m.start_ts, end_ts: m.end_ts });
		manualByParticipant.set(m.participant_id, list);
	}

	const calendarRows = userIds.length
		? db
				.select({
					user_id: calendars.user_id,
					start_ts: calendarBlocks.start_ts,
					end_ts: calendarBlocks.end_ts,
					is_floating: calendarBlocks.is_floating
				})
				.from(calendarBlocks)
				.innerJoin(calendars, eq(calendarBlocks.calendar_id, calendars.id))
				.where(inArray(calendars.user_id, userIds))
				.all()
		: [];
	// Floating blocks are stored as wall-clock times; convert them to UTC in the
	// calendar owner's time zone so they can be compared against the UTC grid
	// (ARCHITECTURE.md §3.4).
	const tzByUser = new Map(userRows.map((u) => [u.id, u.tz_id ?? 'UTC']));
	const calendarByUser = new Map<string, UtcInterval[]>();
	for (const c of calendarRows) {
		const list = calendarByUser.get(c.user_id) ?? [];
		if (c.is_floating) {
			const converted = floatingToUtc(c.start_ts, c.end_ts, tzByUser.get(c.user_id) ?? 'UTC');
			if (converted) list.push(converted);
		} else {
			list.push({ start_ts: c.start_ts, end_ts: c.end_ts });
		}
		calendarByUser.set(c.user_id, list);
	}

	const availabilities: ParticipantAvailability[] = [];
	let viewerParticipantId: string | null = null;
	let viewerHasOpened = false;

	for (const p of participantRows) {
		const user = userById.get(p.user_id);
		if (!user) continue;
		availabilities.push({
			participant: {
				id: p.id,
				user_id: p.user_id,
				username: user.username,
				profile_picture: user.profile_picture,
				has_opened: p.has_opened,
				is_organizer: false
			},
			sleep:
				user.sleep_start && user.sleep_end
					? { start: user.sleep_start, end: user.sleep_end }
					: null,
			tz_id: user.tz_id ?? 'UTC',
			calendar_blocks: calendarByUser.get(p.user_id) ?? [],
			manual_busy: manualByParticipant.get(p.id) ?? []
		});
		if (p.user_id === viewerId) {
			viewerParticipantId = p.id;
			viewerHasOpened = p.has_opened;
		}
	}

	return { availabilities, viewerParticipantId, viewerHasOpened };
}

/**
 * Load a user's calendars (with their merged busy blocks) for the editing
 * overlay, ordered by creation time so colors stay stable.
 */
function loadCalendarLayers(userId: string, tzId: string): AvailabilityLayer[] {
	const calendarRows = db
		.select({ id: calendars.id, name: calendars.name, created_at: calendars.created_at })
		.from(calendars)
		.where(eq(calendars.user_id, userId))
		.orderBy(calendars.created_at)
		.all();
	const calendarById = new Map(calendarRows.map((c) => [c.id, c.name]));

	const blockRows = db
		.select({
			calendar_id: calendarBlocks.calendar_id,
			start_ts: calendarBlocks.start_ts,
			end_ts: calendarBlocks.end_ts,
			is_floating: calendarBlocks.is_floating
		})
		.from(calendarBlocks)
		.where(
			inArray(
				calendarBlocks.calendar_id,
				calendarRows.map((c) => c.id)
			)
		)
		.all();

	const blocksByCalendar = new Map<string, UtcInterval[]>();
	for (const b of blockRows) {
		const block = b.is_floating
			? floatingToUtc(b.start_ts, b.end_ts, tzId)
			: { start_ts: b.start_ts, end_ts: b.end_ts };
		if (!block) continue;
		const list = blocksByCalendar.get(b.calendar_id) ?? [];
		list.push(block);
		blocksByCalendar.set(b.calendar_id, list);
	}

	return calendarRows.map((c, i) => ({
		id: `cal_${c.id}`,
		label: calendarById.get(c.id) ?? 'Calendar',
		color: CALENDAR_COLORS[i % CALENDAR_COLORS.length],
		// Within a calendar, overlapping blocks merge into a single block.
		blocks: mergeIntervals(blocksByCalendar.get(c.id) ?? []).map((b) => [b.start_ts, b.end_ts]),
		readonly: true
	}));
}

/**
 * Build the heatmap data for an event as seen by `viewerId` in `viewerTzId`.
 */
export function buildHeatmap(event: EventRow, viewerId: string, viewerTzId: string): HeatmapData {
	const { availabilities, viewerParticipantId, viewerHasOpened } = loadParticipants(
		event.id,
		viewerId
	);

	const isOrganizer = event.organizer_id === viewerId;
	const hasJoined = viewerParticipantId !== null;
	const isPendingInvite = hasJoined && !viewerHasOpened && event.visibility === 'private';

	// Which participants are counted in the grid?
	//  - private events: only those who have opened the invite (has_opened = 1)
	//  - link events: everyone who has joined
	const counted = availabilities.filter((a) => {
		if (event.visibility === 'private') return a.participant.has_opened;
		return true;
	});

	// Build the day columns in the viewer's local time zone.
	const days = buildDays(event.date_range_start, event.date_range_end, viewerTzId);

	// Each counted participant's final busy intervals only depend on the event's
	// date range, not on the day/minute. Compute them once up front.
	const busyByParticipant = new Map(
		counted.map((a) => [
			a.participant.id,
			computeBusyIntervals(
				{
					sleep: a.sleep,
					tz_id: a.tz_id,
					calendar_blocks: a.calendar_blocks,
					manual_busy: a.manual_busy,
					manual_free: []
				},
				event.date_range_start,
				event.date_range_end
			)
		])
	);

	// The continuous read model: per day, a run-length encoded free count.
	const totalCounted = counted.length;
	const runs = days.map((day) => computeDayRuns(day, busyByParticipant, totalCounted));

	const participantBusy: ParticipantBusy[] = counted.map((a) => ({
		participant: a.participant,
		busy: (busyByParticipant.get(a.participant.id) ?? []).map((b) => [b.start_ts, b.end_ts])
	}));

	const notResponded = availabilities.filter((a) => !counted.includes(a)).map((a) => a.participant);

	// The current user's editing layers: per-calendar blocks (each its own color),
	// the sleep layer, and their existing custom unavailability.
	const layers: AvailabilityLayer[] = loadCalendarLayers(viewerId, viewerTzId);

	const viewerAvail = availabilities.find((a) => a.participant.id === viewerParticipantId);
	if (viewerAvail?.sleep) {
		layers.push({
			id: 'sleep',
			label: 'Sleep',
			color: SLEEP_COLOR,
			blocks: expandSleepWindowForEvent(viewerAvail.sleep, viewerAvail.tz_id, event).map((b) => [
				b.start_ts,
				b.end_ts
			]),
			readonly: true
		});
	}

	const myManualBusy = viewerAvail?.manual_busy ?? [];

	return {
		event_id: event.id,
		title: event.title,
		visibility: event.visibility,
		can_edit: hasJoined && !isPendingInvite,
		is_organizer: isOrganizer,
		has_joined: hasJoined,
		is_pending_invite: isPendingInvite,
		participant_id: viewerParticipantId,
		days,
		runs,
		participants: counted.map((a) => a.participant),
		participant_busy: participantBusy,
		not_responded: notResponded,
		layers,
		my_manual_busy: myManualBusy.map((b) => [b.start_ts, b.end_ts]),
		finalized_start_ts: event.finalized_start_ts,
		finalized_end_ts: event.finalized_end_ts
	};
}

/**
 * Compute a day column's availability as run-length-encoded free counts. Each
 * minute offset (from viewer-local midnight) gets a free count = total counted
 * minus the number of counted participants busy at that minute. Contiguous
 * minutes with the same count collapse into a single run.
 */
function computeDayRuns(
	day: HeatmapDay,
	busyByParticipant: Map<string, UtcInterval[]>,
	totalCounted: number
): AvailabilityRun[] {
	const MINUTES = 24 * 60;
	const dayStart = DateTime.fromISO(day.start_ts, { zone: 'utc' });
	const busyAt: number[] = new Array<number>(MINUTES).fill(0);

	for (const intervals of busyByParticipant.values()) {
		for (const iv of intervals) {
			const s = DateTime.fromISO(iv.start_ts, { zone: 'utc' });
			const e = DateTime.fromISO(iv.end_ts, { zone: 'utc' });
			if (!s.isValid || !e.isValid) continue;
			// Skip intervals entirely outside this day column.
			if (e <= dayStart) continue;
			const dayEnd = dayStart.plus({ minutes: MINUTES });
			if (s >= dayEnd) continue;
			// Clamp the interval to the day, then map to minute offsets.
			const lo = s < dayStart ? dayStart : s;
			const hi = e > dayEnd ? dayEnd : e;
			const loMin = Math.max(0, Math.round(lo.diff(dayStart, 'minutes').minutes));
			const hiMin = Math.min(MINUTES, Math.round(hi.diff(dayStart, 'minutes').minutes));
			for (let m = loMin; m < hiMin; m++) busyAt[m]++;
		}
	}

	const runs: AvailabilityRun[] = [];
	for (let m = 0; m < MINUTES;) {
		const freeCount = totalCounted - busyAt[m];
		let len = 1;
		while (m + len < MINUTES && totalCounted - busyAt[m + len] === freeCount) len++;
		runs.push({ start_minute: m, minutes: len, free_count: freeCount });
		m += len;
	}
	return runs;
}

/** Build the day columns in the viewer's local time zone. */
function buildDays(start: CalendarDate, end: CalendarDate, viewerTzId: string): HeatmapDay[] {
	const days: HeatmapDay[] = [];
	let date = start;
	while (date <= end) {
		const dayStart = localToUtc(date, '00:00:00', viewerTzId);
		const dayEnd = localToUtc(addDays(date, 1), '00:00:00', viewerTzId);
		days.push({
			date,
			label: formatDayLabel(dayStart, viewerTzId),
			start_ts: dayStart,
			end_ts: dayEnd
		});
		date = addDays(date, 1);
	}
	return days;
}

/**
 * Convert a floating (wall-clock) calendar block to a UTC interval in the
 * calendar owner's time zone. Floating times carry no offset, so they are
 * interpreted as local wall-clock times in `tzId` (ARCHITECTURE.md §3.4).
 * Returns null when the wall-clock strings are malformed.
 */
function floatingToUtc(startWall: string, endWall: string, tzId: string): UtcInterval | null {
	const start = wallClockToUtc(startWall, tzId);
	const end = wallClockToUtc(endWall, tzId);
	if (!start || !end) return null;
	return { start_ts: start, end_ts: end };
}

/** Convert a 'YYYY-MM-DDTHH:mm:ss' wall-clock string to a UTC timestamp in `tzId`. */
function wallClockToUtc(wall: string, tzId: string): UtcTimestamp | null {
	const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})$/.exec(wall);
	if (!match) return null;
	return localToUtc(match[1], match[2], tzId);
}

/** Expand the sleep window for every day in the event's range (plus the day
 * before, so the first day's early-morning sleep is included). */
function expandSleepWindowForEvent(
	sleep: { start: TimeOfDay; end: TimeOfDay },
	tzId: string,
	event: EventRow
): UtcInterval[] {
	const out: UtcInterval[] = [];
	let date = addDays(event.date_range_start, -1);
	while (date <= event.date_range_end) {
		const { start_ts, end_ts } = expandDailyWindow(date, sleep.start, sleep.end, tzId);
		out.push({ start_ts, end_ts });
		date = addDays(date, 1);
	}
	return out;
}

/** Load the organizer's username for an event. */
export function getOrganizerUsername(organizerId: string): string | null {
	const row = db
		.select({ username: users.username })
		.from(users)
		.where(eq(users.id, organizerId))
		.get();
	return row?.username ?? null;
}

/** Check whether a user is a participant of an event. */
export function isParticipant(eventId: string, userId: string): boolean {
	const row = db
		.select({ id: participants.id })
		.from(participants)
		.where(and(eq(participants.event_id, eventId), eq(participants.user_id, userId)))
		.get();
	return row !== undefined;
}

/** Mark a participant as having opened the event (has_opened = 1). */
export function markOpened(eventId: string, userId: string): void {
	db.update(participants)
		.set({ has_opened: true })
		.where(and(eq(participants.event_id, eventId), eq(participants.user_id, userId)))
		.run();
}
