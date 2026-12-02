import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { and, eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { env } from '$env/dynamic/private';
import { db } from '$lib/server/db';
import { events, manualBlocks, participants, users } from '$lib/server/db/schema';
import {
	buildHeatmap,
	getEventBySlug,
	getOrganizerUsername,
	isParticipant,
	markOpened
} from '$lib/server/heatmap';
import { getFormString } from '$lib/server/form';
import type { UserSummary } from '$lib/types';

export const load: PageServerLoad = ({ params, locals }) => {
	if (!locals.user) throw redirect(302, '/');

	const event = getEventBySlug(params.slug);
	if (!event) throw redirect(302, '/events');

	const isOrganizer = event.organizer_id === locals.user.id;
	const joined = isParticipant(event.id, locals.user.id);

	// Access control:
	//  - link events: any logged-in user can view.
	//  - private events: only invited participants (or the organizer) can view.
	if (event.visibility === 'private' && !joined && !isOrganizer) {
		throw redirect(302, '/events');
	}

	// Opening the event page flips has_opened for private-event invites.
	if (joined && event.visibility === 'private') {
		markOpened(event.id, locals.user.id);
	}

	// The viewer's time zone, auto-detected from the browser.
	const viewerRow = db
		.select({ tz_id: users.tz_id })
		.from(users)
		.where(eq(users.id, locals.user.id))
		.get();
	const viewerTzId = viewerRow?.tz_id ?? 'UTC';

	const heatmap = buildHeatmap(event, locals.user.id, viewerTzId);

	// Users available to invite (private events, organizer only).
	let inviteCandidates: UserSummary[] = [];
	let invitedUserIds: string[] = [];
	if (isOrganizer && event.visibility === 'private') {
		const participantRows = db
			.select({ user_id: participants.user_id })
			.from(participants)
			.where(eq(participants.event_id, event.id))
			.all();
		invitedUserIds = participantRows.map((p) => p.user_id);
		// Candidates = all users except those already invited and the organizer.
		const allUsers = db
			.select({ id: users.id, username: users.username, profile_picture: users.profile_picture })
			.from(users)
			.all();
		const invitedSet = new Set(invitedUserIds);
		const viewerId = locals.user.id;
		inviteCandidates = allUsers.filter((u) => u.id !== viewerId && !invitedSet.has(u.id));
	}

	const baseUrl = (env.BASE_URL || '').replace(/\/$/, '');
	const shareUrl = baseUrl ? `${baseUrl}/events/${event.slug}` : `/events/${event.slug}`;

	return {
		event: {
			id: event.id,
			slug: event.slug,
			title: event.title,
			visibility: event.visibility,
			organizer_id: event.organizer_id,
			organizer_username: getOrganizerUsername(event.organizer_id) ?? 'Unknown',
			tz_id: event.tz_id,
			date_range_start: event.date_range_start,
			date_range_end: event.date_range_end,
			finalized_start_ts: event.finalized_start_ts,
			finalized_end_ts: event.finalized_end_ts
		},
		heatmap,
		isOrganizer,
		joined,
		inviteCandidates,
		invitedUserIds,
		shareUrl
	};
};

export const actions: Actions = {
	join: ({ params, locals }) => {
		if (!locals.user) throw redirect(302, '/');
		const event = getEventBySlug(params.slug);
		if (!event) return fail(404, { joinError: 'Event not found.' });
		if (event.visibility !== 'link')
			return fail(400, { joinError: 'This event is not joinable by link.' });

		const existing = isParticipant(event.id, locals.user.id);
		if (!existing) {
			db.insert(participants)
				.values({ event_id: event.id, user_id: locals.user.id, has_opened: true })
				.run();
		}
		return { joined: true };
	},

	invite: async ({ params, locals, request }) => {
		if (!locals.user) throw redirect(302, '/');
		const event = getEventBySlug(params.slug);
		if (!event) return fail(404, { inviteError: 'Event not found.' });
		if (event.organizer_id !== locals.user.id)
			return fail(403, { inviteError: 'Only the organizer can invite.' });
		if (event.visibility !== 'private')
			return fail(400, { inviteError: 'Only private events support invitations.' });

		const form = await request.formData();
		const username = getFormString(form, 'username').trim();
		if (!username) return fail(400, { inviteError: 'Choose a user to invite.' });

		const target = db
			.select({ id: users.id })
			.from(users)
			.where(eq(users.username, username))
			.get();
		if (!target) return fail(400, { inviteError: 'That user does not exist.' });
		if (target.id === locals.user.id)
			return fail(400, { inviteError: 'You cannot invite yourself.' });

		const existing = isParticipant(event.id, target.id);
		if (existing) return fail(400, { inviteError: 'That user is already invited.' });

		db.insert(participants)
			.values({ event_id: event.id, user_id: target.id, has_opened: false })
			.run();
		return { invited: username };
	},

	'update-availability': async ({ params, locals, request }) => {
		if (!locals.user) throw redirect(302, '/');
		const event = getEventBySlug(params.slug);
		if (!event) return fail(404, { availabilityError: 'Event not found.' });

		const participant = db
			.select({ id: participants.id })
			.from(participants)
			.where(and(eq(participants.event_id, event.id), eq(participants.user_id, locals.user.id)))
			.get();
		if (!participant) return fail(403, { availabilityError: 'You must join the event first.' });

		const form = await request.formData();
		const unavailableRaw = getFormString(form, 'unavailable');

		const parsed = parseUnavailable(unavailableRaw);
		if (!parsed.ok) return fail(400, { availabilityError: 'Invalid availability data.' });
		const unavailable = parsed.data;

		// The viewer's time zone (for the "within a single day" check).
		const viewerRow = db
			.select({ tz_id: users.tz_id })
			.from(users)
			.where(eq(users.id, locals.user.id))
			.get();
		const viewerTzId = viewerRow?.tz_id ?? 'UTC';

		// Validate each slot and reject overlapping custom unavailability.
		const intervals: { start_ts: string; end_ts: string }[] = [];
		const seen: { start: DateTime; end: DateTime }[] = [];
		for (const [startRaw, endRaw] of unavailable) {
			const start = DateTime.fromISO(startRaw, { zone: 'utc' });
			const end = DateTime.fromISO(endRaw, { zone: 'utc' });
			if (!start.isValid || !end.isValid || end <= start) {
				return fail(400, { availabilityError: 'Invalid availability interval.' });
			}
			const local = start.setZone(viewerTzId);
			const localEnd = end.setZone(viewerTzId);
			const date = local.toISODate();
			if (!date || date < event.date_range_start || date > event.date_range_end) {
				return fail(400, {
					availabilityError: 'Availability must be within the event date range.'
				});
			}
			// A slot must not span multiple days.
			if (localEnd.toISODate() !== date) {
				return fail(400, {
					availabilityError: 'Unavailable slots cannot span multiple days.'
				});
			}
			for (const s of seen) {
				if (start < s.end && s.start < end) {
					return fail(400, {
						availabilityError: 'Unavailable slots cannot overlap each other.'
					});
				}
			}
			seen.push({ start, end });
			intervals.push({ start_ts: start.toISO() ?? startRaw, end_ts: end.toISO() ?? endRaw });
		}

		// Replace the user's custom unavailability for this event.
		db.delete(manualBlocks).where(eq(manualBlocks.participant_id, participant.id)).run();
		for (const iv of intervals) {
			db.insert(manualBlocks)
				.values({
					participant_id: participant.id,
					start_ts: iv.start_ts,
					end_ts: iv.end_ts,
					busy: true
				})
				.run();
		}

		return { saved: true };
	},

	finalize: async ({ params, locals, request }) => {
		if (!locals.user) throw redirect(302, '/');
		const event = getEventBySlug(params.slug);
		if (!event) return fail(404, { finalizeError: 'Event not found.' });
		if (event.organizer_id !== locals.user.id)
			return fail(403, { finalizeError: 'Only the organizer can finalize the meeting.' });

		const form = await request.formData();
		const startRaw = getFormString(form, 'start_ts');
		const endRaw = getFormString(form, 'end_ts');
		if (!startRaw || !endRaw) return fail(400, { finalizeError: 'Choose a time slot.' });

		// Free-form selection: the organizer drags out an exact start/end.
		const start = DateTime.fromISO(startRaw, { zone: 'utc' });
		const end = DateTime.fromISO(endRaw, { zone: 'utc' });
		if (!start.isValid || !end.isValid || end <= start) {
			return fail(400, { finalizeError: 'Invalid time slot.' });
		}

		// The meeting must fall on a single day within the event's date range.
		const localStart = start.setZone(event.tz_id);
		const localEnd = end.setZone(event.tz_id);
		const date = localStart.toISODate();
		if (!date || date < event.date_range_start || date > event.date_range_end) {
			return fail(400, { finalizeError: 'The slot must be within the event date range.' });
		}
		if (localEnd.toISODate() !== date) {
			return fail(400, { finalizeError: 'The meeting must be within a single day.' });
		}

		db.update(events)
			.set({
				finalized_start_ts: start.toUTC().toISO({ suppressMilliseconds: true }),
				finalized_end_ts: end.toUTC().toISO({ suppressMilliseconds: true })
			})
			.where(eq(events.id, event.id))
			.run();

		return { finalized: true };
	}
};

function parseUnavailable(raw: string): { ok: true; data: [string, string][] } | { ok: false } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false };
	}
	if (!isIntervalList(parsed)) return { ok: false };
	return { ok: true, data: parsed };
}

function isIntervalList(value: unknown): value is [string, string][] {
	if (!Array.isArray(value)) return false;
	return value.every(
		(cell) =>
			Array.isArray(cell) &&
			cell.length === 2 &&
			typeof cell[0] === 'string' &&
			typeof cell[1] === 'string' &&
			cell[0] < cell[1]
	);
}
