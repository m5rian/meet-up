<script lang="ts">
	import { enhance } from '$app/forms';
	import { DateTime } from 'luxon';
	import { SvelteSet } from 'svelte/reactivity';
	import type { AvailabilityRun, HeatmapData, ParticipantBusy } from '$lib/types';
	import { Button } from './';
	import { EditIcon, CloseIcon } from './icons';
	import ParticipantList from './ParticipantList.svelte';
	import HeatmapGrid from './HeatmapGrid.svelte';

	interface Props {
		heatmap: HeatmapData;
		/** When true and the viewer is the organizer, dragging on the grid selects the meeting time. */
		finalizeMode?: boolean;
		/** The selected final slot start (UTC ISO), highlighted when in finalize mode. */
		selectedStart?: string | null;
		/** The selected final slot end (UTC ISO), highlighted when in finalize mode. */
		selectedEnd?: string | null;
		onSelectSlot?: (start: string, end: string) => void;
	}

	let {
		heatmap,
		finalizeMode = false,
		selectedStart = null,
		selectedEnd = null,
		onSelectSlot
	}: Props = $props();

	let editing = $state(false);
	// The viewer's custom unavailability slots as [start,end] UTC ISO pairs.
	let slots = $state<[string, string][]>([]);
	let saveError = $state<string | null>(null);
	// The hovered minute range within a day, or null.
	let hover = $state<{ day: number; start_minute: number; end_minute: number } | null>(null);
	// Participant ids picked in the member list. When non-empty, the grid only
	// counts these people, so you can see one person's (or a subgroup's) availability.
	const filterIds = new SvelteSet<string>();

	function toggleFilter(id: string): void {
		if (!filterIds.delete(id)) filterIds.add(id);
	}

	function addMinutesUtc(ts: string, minutes: number): string {
		const iso = DateTime.fromISO(ts, { zone: 'utc' })
			.plus({ minutes })
			.toISO({ suppressMilliseconds: true });
		return iso ?? ts;
	}

	// When the member filter is active, recompute the per-day availability runs
	// from the filtered participants' busy intervals.
	function buildRunsFromBusy(participants: ParticipantBusy[], dayStart: string): AvailabilityRun[] {
		const MINUTES = 24 * 60;
		const busyAt: number[] = new Array<number>(MINUTES).fill(0);
		const ds = DateTime.fromISO(dayStart, { zone: 'utc' });
		for (const p of participants) {
			for (const [s, e] of p.busy) {
				const st = DateTime.fromISO(s, { zone: 'utc' });
				const et = DateTime.fromISO(e, { zone: 'utc' });
				if (!st.isValid || !et.isValid) continue;
				if (et <= ds) continue;
				const dayEnd = ds.plus({ minutes: MINUTES });
				if (st >= dayEnd) continue;
				const lo = st < ds ? ds : st;
				const hi = et > dayEnd ? dayEnd : et;
				const loMin = Math.max(0, Math.round(lo.diff(ds, 'minutes').minutes));
				const hiMin = Math.min(MINUTES, Math.round(hi.diff(ds, 'minutes').minutes));
				for (let m = loMin; m < hiMin; m++) busyAt[m]++;
			}
		}
		const total = participants.length;
		const runs: AvailabilityRun[] = [];
		for (let m = 0; m < MINUTES;) {
			const freeCount = total - busyAt[m];
			let len = 1;
			while (m + len < MINUTES && total - busyAt[m + len] === freeCount) len++;
			runs.push({ start_minute: m, minutes: len, free_count: freeCount });
			m += len;
		}
		return runs;
	}

	// The data the grid renders. When filtering, recompute runs from the selected
	// participants so the heatmap reflects only that subgroup.
	let gridHeatmap = $derived.by((): HeatmapData => {
		if (filterIds.size === 0) return heatmap;
		const selected = heatmap.participant_busy.filter((p) => filterIds.has(p.participant.id));
		return {
			...heatmap,
			runs: heatmap.days.map((day) => buildRunsFromBusy(selected, day.start_ts))
		};
	});

	function enterEdit(): void {
		slots = heatmap.my_manual_busy.map((s) => [s[0], s[1]]);
		saveError = null;
		editing = true;
	}

	function cancelEdit(): void {
		editing = false;
		slots = [];
		hover = null;
	}

	// Submit the current custom unavailability slots.
	function onSave(event: SubmitEvent): void {
		const form = event.currentTarget as HTMLFormElement;
		const input = form.querySelector<HTMLInputElement>('input[name="unavailable"]');
		if (input) input.value = JSON.stringify(slots);
	}

	function onSelectRange(start: string, end: string): void {
		if (finalizeMode && onSelectSlot) onSelectSlot(start, end);
	}

	// Resolve the hovered range into the participant ids that are unavailable
	// (busy or not responded), for dimming the member list.
	let unavailableIds = $derived.by(() => {
		if (!hover) return new SvelteSet<string>();
		const day = heatmap.days[hover.day];
		const rangeStart = DateTime.fromISO(addMinutesUtc(day.start_ts, hover.start_minute), {
			zone: 'utc'
		});
		const rangeEnd = DateTime.fromISO(addMinutesUtc(day.start_ts, hover.end_minute), {
			zone: 'utc'
		});
		const ids = new SvelteSet<string>();
		for (const pb of heatmap.participant_busy) {
			const overlaps = pb.busy.some(([s, e]) => {
				const st = DateTime.fromISO(s, { zone: 'utc' });
				const et = DateTime.fromISO(e, { zone: 'utc' });
				return st.isValid && et.isValid && st < rangeEnd && rangeStart < et;
			});
			if (overlaps) ids.add(pb.participant.id);
		}
		for (const p of heatmap.not_responded) ids.add(p.id);
		return ids;
	});

	// A short readout of the hovered time for the tooltip.
	let hoverLabel = $derived.by(() => {
		if (!hover) return null;
		const day = heatmap.days[hover.day];
		const s = addMinutesUtc(day.start_ts, hover.start_minute);
		const e = addMinutesUtc(day.start_ts, hover.end_minute);
		const fmt = (ts: string) => DateTime.fromISO(ts, { zone: 'utc' }).toFormat('ccc LLL d HH:mm');
		return `${fmt(s)} – ${fmt(e)}`;
	});

	let hasReadonlyLayers = $derived(
		heatmap.layers.some((l) => l.readonly) || heatmap.my_manual_busy.length > 0
	);

	let filtered = $derived(filterIds.size > 0);

	// Toggle wide day columns (the grid scrolls horizontally) vs. fitting all days.
	let fullWidth = $state(false);
</script>

<div class="space-y-4">
	<div class="flex items-center justify-between">
		<div>
			<h2 class="text-lg font-semibold text-gray-900">{heatmap.title}</h2>
			<div class="mt-0.5 h-5 overflow-hidden text-xs font-medium text-indigo-700">
				<p class="truncate">{hoverLabel ?? ''}</p>
			</div>
		</div>
		<div class="flex items-center gap-2">
			<Button type="button" variant="secondary" onclick={() => (fullWidth = !fullWidth)}>
				{fullWidth ? 'Fit days' : 'Full width'}
			</Button>
			{#if heatmap.can_edit}
				{#if editing}
					<form
						method="POST"
						action="?/update-availability"
						use:enhance={() => {
							return ({ result }) => {
								if (result.type === 'success') {
									// Saved: leave editing mode; the loaders re-run so the heatmap
									// reflects the new availability.
									editing = false;
									slots = [];
									hover = null;
								}
							};
						}}
						onsubmit={onSave}
					>
						<input type="hidden" name="unavailable" value="" />
						<div class="flex items-center gap-2">
							<Button type="submit">Save</Button>
							<Button type="button" variant="secondary" onclick={cancelEdit}>
								<CloseIcon class="h-4 w-4" />
								Cancel
							</Button>
						</div>
					</form>
				{:else}
					<Button type="button" variant="secondary" onclick={enterEdit}>
						<EditIcon class="h-4 w-4" />
						Edit availability
					</Button>
				{/if}
			{/if}
		</div>
	</div>

	{#if saveError}
		<div class="rounded-md bg-red-50 p-3 text-sm text-red-700">{saveError}</div>
	{/if}

	{#if heatmap.is_pending_invite}
		<div class="rounded-md bg-amber-50 p-3 text-sm text-amber-800">
			You have a pending invite. Open the invite to mark your availability.
		</div>
	{:else if !heatmap.has_joined && heatmap.visibility === 'link'}
		<div class="rounded-md bg-blue-50 p-3 text-sm text-blue-800">
			You're viewing this event without joining. Join to mark your availability.
		</div>
	{/if}

	{#if editing}
		<div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
			<span class="flex items-center gap-1">
				<span class="inline-block h-3 w-3 rounded bg-white ring-1 ring-gray-300"></span>
				Available
			</span>
			{#each heatmap.layers as layer (layer.id)}
				{#if layer.readonly}
					<span class="flex items-center gap-1">
						<span class="inline-block h-3 w-3 rounded {layer.color}"></span>
						{layer.label}
					</span>
				{/if}
			{/each}
			<span class="flex items-center gap-1">
				<span class="inline-block h-3 w-3 rounded bg-indigo-500"></span>
				Unavailable (drag to add)
			</span>
		</div>
		{#if !hasReadonlyLayers}
			<div class="rounded-md bg-indigo-50 p-3 text-sm text-indigo-800">
				Everything is available. Drag on a day to mark times you are unavailable.
			</div>
		{/if}
	{/if}

	<div class="flex flex-col gap-6 lg:flex-row">
		<HeatmapGrid
			heatmap={gridHeatmap}
			{editing}
			selectable={finalizeMode && !editing}
			{selectedStart}
			{selectedEnd}
			finalizedStart={gridHeatmap.finalized_start_ts}
			finalizedEnd={gridHeatmap.finalized_end_ts}
			{filtered}
			{fullWidth}
			{slots}
			onSlotsChange={(next: [string, string][]) => (slots = next)}
			{onSelectRange}
			onHover={(range: { day: number; start_minute: number; end_minute: number } | null) =>
				(hover = range)}
		/>
		<ParticipantList
			participants={heatmap.participants}
			{unavailableIds}
			selectedIds={filterIds}
			onToggleSelect={toggleFilter}
			onClearSelect={() => {
				filterIds.clear();
			}}
			class="shrink-0 lg:sticky lg:top-4 lg:w-56 lg:self-start"
		/>
	</div>
</div>
