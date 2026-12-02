/**
 * Shared domain types used across server loaders and Svelte components.
 *
 * These live under `src/lib` so both the server (`src/lib/server`) and the UI
 * (`src/lib/components`) can import them without a server-only import chain
 * (see UI_COMPONENTS.md §3).
 */

/** A user as exposed to the UI (never includes password_hash or ics_url_enc). */
export interface UserProfile {
	id: string;
	username: string;
	profile_picture: string | null;
	tz_id: string | null;
	sleep_start: string | null; // local wall-clock 'HH:mm:ss'
	sleep_end: string | null; // local wall-clock 'HH:mm:ss'
}

/** The current user's calendar sync status (from the `sync_jobs` table). */
export interface SyncStatus {
	last_success_at: Date | null;
	last_attempt_at: Date | null;
	last_error: string | null;
}

/** A calendar the user has connected (a live ICS URL or an uploaded .ics file). */
export interface CalendarConnection {
	id: string;
	name: string;
	source: 'url' | 'file';
	/** The decrypted live URL, when this is a URL calendar. */
	url: string | null;
	/** This calendar's sync status (per-calendar, from `sync_jobs`). */
	syncStatus: SyncStatus;
}

/** A user as shown in the invite picker (username + picture). */
export interface UserSummary {
	id: string;
	username: string;
	profile_picture: string | null;
}

export type EventVisibility = 'private' | 'link';

/** An event row as loaded for the events list. */
export interface EventSummary {
	id: string;
	slug: string;
	title: string;
	visibility: EventVisibility;
	organizer_id: string;
	organizer_username: string;
	tz_id: string;
	date_range_start: string; // 'YYYY-MM-DD'
	date_range_end: string; // 'YYYY-MM-DD'
	finalized_start_ts: string | null;
	finalized_end_ts: string | null;
	created_at: number;
	/** True when the current user is the organizer. */
	is_organizer: boolean;
	/** True when the current user has a participants row for this event. */
	joined: boolean;
}

/** A participant on an event, with their availability-relevant data. */
export interface ParticipantSummary {
	id: string;
	user_id: string;
	username: string;
	profile_picture: string | null;
	has_opened: boolean;
	/** True when this participant is the event organizer. */
	is_organizer: boolean;
}

/** A day column in the continuous heatmap. */
export interface HeatmapDay {
	/** 'YYYY-MM-DD' in the viewer's local time zone. */
	date: string;
	/** Display label, e.g. 'Mon 17'. */
	label: string;
	/** The viewer-local start of the day as a UTC ISO timestamp. */
	start_ts: string;
	/** The viewer-local end of the day as a UTC ISO timestamp. */
	end_ts: string;
}

/**
 * A contiguous run of minutes within one day column where the number of free
 * participants is constant. The continuous heatmap is rendered from these runs
 * so availability boundaries stay exact to the minute.
 */
export interface AvailabilityRun {
	/** Start minute offset from the viewer-local midnight of that day (0..1440). */
	start_minute: number;
	/** Length of the run in minutes (>= 1). */
	minutes: number;
	/** Number of counted participants who are free across this run. */
	free_count: number;
}

/** A participant plus their merged busy intervals, used for hover tooltips. */
export interface ParticipantBusy {
	participant: ParticipantSummary;
	/** Merged busy intervals as [start,end] UTC ISO pairs. */
	busy: [string, string][];
}

/**
 * A colored unavailability layer shown in the editing overlay. Calendar and sleep
 * layers are read-only (rendered from imported data); the custom layer holds the
 * user's drag-created unavailability slots.
 */
export interface AvailabilityLayer {
	/** Stable id: 'cal_<calendarId>', 'sleep', or 'custom'. */
	id: string;
	/** Display label (calendar name, 'Sleep', 'Unavailable'). */
	label: string;
	/** Tailwind background class used to color this layer's blocks. */
	color: string;
	/** Merged blocks as [start,end] UTC ISO pairs. */
	blocks: [string, string][];
	/** True when this layer cannot be edited directly in the event view. */
	readonly: boolean;
}

/** The fully-shaped data the heatmap component renders. */
export interface HeatmapData {
	event_id: string;
	title: string;
	visibility: EventVisibility;
	/** True when the current user can edit availability (they are a counted participant). */
	can_edit: boolean;
	/** True when the current user is the organizer. */
	is_organizer: boolean;
	/** True when the current user has joined/opened this event. */
	has_joined: boolean;
	/** True when the current user is a pending invite on a private event. */
	is_pending_invite: boolean;
	/** The current user's participant id, when they have one. */
	participant_id: string | null;
	days: HeatmapDay[];
	/** Per-day availability bands, index-aligned with `days`. */
	runs: AvailabilityRun[][];
	/** The counted participants shown in the grid, used for the member list. */
	participants: ParticipantSummary[];
	/** Merged busy intervals per counted participant, for hover tooltips. */
	participant_busy: ParticipantBusy[];
	/** Participants not counted (private, unopened invites). */
	not_responded: ParticipantSummary[];
	/** The current user's unavailability layers for the editing overlay. */
	layers: AvailabilityLayer[];
	/** The current user's custom unavailability slots, as [start,end] UTC ISO pairs. */
	my_manual_busy: [string, string][];
	/** The finalized meeting's start timestamp (UTC ISO), or null when not yet finalized. */
	finalized_start_ts: string | null;
	/** The finalized meeting's end timestamp (UTC ISO), or null when not yet finalized. */
	finalized_end_ts: string | null;
}
