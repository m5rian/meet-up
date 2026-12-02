<script lang="ts">
	import { enhance } from '$app/forms';
	import { DateTime } from 'luxon';
	import { SvelteSet } from 'svelte/reactivity';
	import type { HeatmapData, HeatmapSlot } from '$lib/types';
	import { Button } from './';
	import { EditIcon, CloseIcon } from './icons';
	import ParticipantList from './ParticipantList.svelte';
	import HeatmapGrid from './HeatmapGrid.svelte';

	interface Props {
		heatmap: HeatmapData;
		/** When true and the viewer is the organizer, cells can be clicked to select the final slot. */
		finalizeMode?: boolean;
		/** The selected final slot start (UTC ISO), highlighted when in finalize mode. */
		selectedStart?: string | null;
		onSelectSlot?: (start: string, end: string) => void;
	}

	let { heatmap, finalizeMode = false, selectedStart = null, onSelectSlot }: Props = $props();

	let editing = $state(false);
	// Cells the user has marked busy in editing mode, keyed by `${rowIdx}:${dayIdx}`.
	let busyCells = $state<Record<string, boolean>>({});
	let hovered = $state<{ row: number; day: number } | null>(null);
	// Viewport position of the pointer, used to place the hover tooltip.
	let pointer = $state({ x: 0, y: 0 });
	let saveError = $state<string | null>(null);
	// Participant ids picked in the member list. When non-empty, the grid only
	// counts these people, so you can see one person's (or a subgroup's) availability.
	const filterIds = new SvelteSet<string>();

	function toggleFilter(id: string): void {
		if (!filterIds.delete(id)) filterIds.add(id);
	}

	let gridHeatmap = $derived.by((): HeatmapData => {
		if (filterIds.size === 0) return heatmap;
		const keep = (p: { id: string }) => filterIds.has(p.id);
		return {
			...heatmap,
			cells: heatmap.cells.map((row) =>
				row.map((slot) => {
					const free = slot.free.filter(keep);
					const busy = slot.busy.filter(keep);
					const total = free.length + busy.length;
					return { ...slot, free, busy, free_ratio: total > 0 ? free.length / total : 0 };
				})
			)
		};
	});

	function cellKey(row: number, day: number): string {
		return String(row) + ':' + String(day);
	}

	// The cell's UTC interval = viewer-local midnight of that day + row offset.
	function cellInterval(row: number, day: number): [string, string] {
		const dayStart = heatmap.days[day].start_ts;
		const start = addMinutesUtc(dayStart, heatmap.rows[row].offset_minutes);
		const end = addMinutesUtc(
			dayStart,
			heatmap.rows[row].offset_minutes + heatmap.rows[row].duration_minutes
		);
		return [start, end];
	}

	function addMinutesUtc(ts: string, minutes: number): string {
		const iso = DateTime.fromISO(ts, { zone: 'utc' })
			.plus({ minutes })
			.toISO({ suppressMilliseconds: true });
		return iso ?? ts;
	}

	// The cells that are busy "by default" (sleep ∪ calendar), used to compute
	// the manual override deltas on save.
	function autoBusyCells(): Record<string, boolean> {
		const map: Record<string, boolean> = {};
		const blocks = [...heatmap.my_sleep_blocks, ...heatmap.my_calendar_blocks];
		for (let r = 0; r < heatmap.rows.length; r++) {
			for (let d = 0; d < heatmap.days.length; d++) {
				const [cellStart, cellEnd] = cellInterval(r, d);
				if (blocks.some(([s, e]) => s < cellEnd && cellStart < e)) {
					map[cellKey(r, d)] = true;
				}
			}
		}
		return map;
	}

	function enterEdit(): void {
		// Pre-fill from the user's final busy blocks (sleep ∪ calendar ∪ manual busy − manual free).
		const map: Record<string, boolean> = {};
		for (let r = 0; r < heatmap.rows.length; r++) {
			for (let d = 0; d < heatmap.days.length; d++) {
				const [cellStart, cellEnd] = cellInterval(r, d);
				if (heatmap.my_busy_blocks.some(([s, e]) => s < cellEnd && cellStart < e)) {
					map[cellKey(r, d)] = true;
				}
			}
		}
		busyCells = map;
		saveError = null;
		editing = true;
	}

	function toggleCell(row: number, day: number): void {
		const key = cellKey(row, day);
		busyCells[key] = !busyCells[key];
	}

	// Drag-to-paint: the cell where the drag starts decides the paint value (its
	// toggled state), and every cell in the rectangle between that anchor and the
	// pointer is set to it. Painting from a snapshot lets the rectangle shrink
	// again when the pointer moves back.
	let drag: {
		row: number;
		day: number;
		value: boolean;
		base: Record<string, boolean>;
		last: string;
	} | null = null;

	function paintStart(row: number, day: number): void {
		drag = {
			row,
			day,
			value: !busyCells[cellKey(row, day)],
			base: { ...busyCells },
			last: ''
		};
		paintTo(row, day);
	}

	// Touch can't paint on pointerdown: the grid would then swallow every swipe
	// and the page could not scroll. Instead a tap toggles one cell, a long press
	// starts a drag, and a swipe scrolls (the browser takes the gesture over and
	// fires pointercancel, which drops the pending press).
	const LONG_PRESS_MS = 350;
	let pressTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingTap: { row: number; day: number } | null = null;

	function pressStart(row: number, day: number, pointerType: string): void {
		if (pointerType !== 'touch') {
			paintStart(row, day);
			return;
		}
		pendingTap = { row, day };
		pressTimer = setTimeout(() => {
			pendingTap = null;
			paintStart(row, day);
		}, LONG_PRESS_MS);
	}

	function pressEnd(tap: boolean): void {
		clearTimeout(pressTimer);
		if (tap && pendingTap) toggleCell(pendingTap.row, pendingTap.day);
		pendingTap = null;
		drag = null;
	}

	// While a touch drag is active, stop the page from scrolling under the finger.
	// Needs a non-passive listener, which Svelte's ontouchmove attribute is not.
	$effect(() => {
		if (!editing) return;
		const block = (e: TouchEvent) => {
			if (drag) e.preventDefault();
		};
		window.addEventListener('touchmove', block, { passive: false });
		return () => {
			window.removeEventListener('touchmove', block);
		};
	});

	function paintTo(row: number, day: number): void {
		if (!drag || drag.last === cellKey(row, day)) return;
		drag.last = cellKey(row, day);
		const next = { ...drag.base };
		for (let r = Math.min(drag.row, row); r <= Math.max(drag.row, row); r++) {
			for (let d = Math.min(drag.day, day); d <= Math.max(drag.day, day); d++) {
				next[cellKey(r, d)] = drag.value;
			}
		}
		busyCells = next;
	}

	// Compute the manual override deltas and submit them.
	function onSave(event: SubmitEvent): void {
		const auto = autoBusyCells();
		const manualBusy: [string, string][] = [];
		const manualFree: [string, string][] = [];
		for (const key of Object.keys(busyCells)) {
			if (busyCells[key] && !auto[key]) {
				const [r, d] = key.split(':').map(Number);
				manualBusy.push(cellInterval(r, d));
			}
		}
		for (const key of Object.keys(auto)) {
			if (!busyCells[key]) {
				const [r, d] = key.split(':').map(Number);
				manualFree.push(cellInterval(r, d));
			}
		}
		const form = event.currentTarget as HTMLFormElement;
		const busyInput = form.querySelector<HTMLInputElement>('input[name="busy_cells"]');
		const freeInput = form.querySelector<HTMLInputElement>('input[name="free_cells"]');
		if (busyInput) busyInput.value = JSON.stringify(manualBusy);
		if (freeInput) freeInput.value = JSON.stringify(manualFree);
	}

	function hoveredSlot(): HeatmapSlot | null {
		if (!hovered) return null;
		return heatmap.cells[hovered.row]?.[hovered.day] ?? null;
	}

	let hoveredSlotValue = $derived(hoveredSlot());

	// The participant ids that are unavailable in the hovered slot (busy or not
	// responded). When nothing is hovered, all members stay fully visible.
	let unavailableIds = $derived.by(() => {
		const slot = hoveredSlotValue;
		if (!slot) return new Set<string>();
		return new Set([...slot.busy, ...slot.not_responded].map((p) => p.id));
	});

	// When in finalize mode, clicking a cell reports its UTC interval upward.
	// Only cells inside the organizer's availability window are selectable.
	const windowRange = $derived.by(() => {
		const w = heatmap.organizer_window;
		if (!w) return null;
		return { start: w.start_offset_minutes, end: w.end_offset_minutes };
	});

	function isInWindow(row: number): boolean {
		if (!windowRange) return true;
		const r = heatmap.rows[row];
		return (
			r.offset_minutes >= windowRange.start &&
			r.offset_minutes + r.duration_minutes <= windowRange.end
		);
	}

	function handleSelect(row: number, day: number): void {
		if (!finalizeMode || !onSelectSlot) return;
		if (!isInWindow(row)) return;
		const [start, end] = cellInterval(row, day);
		onSelectSlot(start, end);
	}
</script>

<svelte:window
	onpointerup={() => {
		pressEnd(true);
	}}
	onpointercancel={() => {
		pressEnd(false);
	}}
/>

<div class="space-y-4">
	<div class="flex items-center justify-between">
		<div class="flex items-center gap-3">
			<h2 class="text-lg font-semibold text-gray-900">{heatmap.title}</h2>
			{#if heatmap.organizer_window}
				<span class="rounded bg-gray-100 px-2 py-1 text-xs text-gray-600">
					Organizer window: {heatmap.organizer_window.reference_label}
					({heatmap.organizer_window.start_label} – {heatmap.organizer_window.end_label} your time)
				</span>
			{/if}
		</div>
		{#if heatmap.can_edit}
			{#if editing}
				<form method="POST" action="?/update-availability" use:enhance onsubmit={onSave}>
					<input type="hidden" name="busy_cells" value="" />
					<input type="hidden" name="free_cells" value="" />
					<div class="flex items-center gap-2">
						<Button type="submit">Save</Button>
						<Button type="button" variant="secondary" onclick={() => (editing = false)}>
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

	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="flex flex-col gap-6 lg:flex-row"
		onmousemove={(e) => (pointer = { x: e.clientX, y: e.clientY })}
	>
		<HeatmapGrid
			heatmap={gridHeatmap}
			filtered={filterIds.size > 0}
			{editing}
			selectable={finalizeMode && !editing}
			{selectedStart}
			finalizedStart={gridHeatmap.finalized_start_ts}
			{windowRange}
			{busyCells}
			onToggle={toggleCell}
			onPaintStart={pressStart}
			onPaintMove={paintTo}
			onSelect={handleSelect}
			onHover={(row: number, day: number) => (hovered = { row, day })}
			onLeave={() => (hovered = null)}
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

	{#if hoveredSlotValue && hovered && !editing}
		{@const slot = hoveredSlotValue}
		<!-- Flip to the left of the pointer near the right edge so it stays on screen. -->
		<div
			role="tooltip"
			class="pointer-events-none fixed z-20 w-56 rounded-md bg-gray-900 p-3 text-xs text-white shadow-lg"
			style="top: {pointer.y + 16}px; left: {pointer.x + 16 + 224 > window.innerWidth
				? pointer.x - 16 - 224
				: pointer.x + 16}px;"
		>
			<div class="mb-2 font-medium">
				{heatmap.days[hovered.day].label}, {heatmap.rows[hovered.row].label}
			</div>
			{#each [{ label: 'Available', people: slot.free }, { label: 'Busy', people: slot.busy }, { label: 'No response', people: slot.not_responded }] as group (group.label)}
				{#if group.people.length > 0}
					<div class="mt-1 text-gray-400">{group.label} ({group.people.length})</div>
					<div class="text-gray-100">{group.people.map((p) => p.username).join(', ')}</div>
				{/if}
			{/each}
		</div>
	{/if}
</div>
