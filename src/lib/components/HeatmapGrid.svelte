<script lang="ts">
	import { DateTime } from 'luxon';
	import type { AvailabilityRun, HeatmapData } from '$lib/types';

	// Geometry of the continuous timeline.
	const PX_PER_MIN = 1.2;
	const DAY_PX = 24 * 60 * PX_PER_MIN;
	// Minimum width of a day column; columns share the available width so all
	// days fit on screen (only scrolling when there are too many to be readable).
	const MIN_DAY_W = 140;
	// Fixed day width used when "full width" is toggled on, so the grid is wider
	// than the viewport and scrolls horizontally for more detail.
	const WIDE_DAY_W = 240;
	const TIME_W = 62;
	const HEADER_H = 40;
	// Drag-created/adjusted slots snap to 15-minute boundaries.
	const SNAP = 15;
	// A single click (no drag) creates a 30-minute slot.
	const CLICK_SLOT = 30;

	// Discrete green scale, lightest first, for the read-view availability band.
	const PALETTE = [
		'bg-green-50',
		'bg-green-200',
		'bg-green-300',
		'bg-green-400',
		'bg-green-500',
		'bg-green-600',
		'bg-green-700',
		'bg-green-800',
		'bg-green-900'
	];

	interface Props {
		heatmap: HeatmapData;
		editing: boolean;
		/** When true (finalize mode), dragging on a day selects a start/end range. */
		selectable: boolean;
		selectedStart: string | null;
		selectedEnd: string | null;
		finalizedStart: string | null;
		finalizedEnd: string | null;
		/** True when the member filter is active. */
		filtered: boolean;
		/** When true, day columns use a fixed wide width (grid scrolls horizontally). */
		fullWidth: boolean;
		/** The custom unavailability slots as [start,end] UTC ISO pairs. */
		slots: [string, string][];
		onSlotsChange: (slots: [string, string][]) => void;
		onSelectRange: (start: string, end: string) => void;
		onHover: (range: { day: number; start_minute: number; end_minute: number } | null) => void;
	}

	let {
		heatmap,
		editing,
		selectable,
		selectedStart,
		selectedEnd,
		finalizedStart,
		finalizedEnd,
		filtered,
		fullWidth,
		slots,
		onSlotsChange,
		onSelectRange,
		onHover
	}: Props = $props();

	// Day column track: fit-all days sharing the width, or a fixed wide track.
	const dayTrack = $derived(
		fullWidth ? `${String(WIDE_DAY_W)}px` : `minmax(${String(MIN_DAY_W)}px, 1fr)`
	);
	const gridTemplate = $derived(
		`${String(TIME_W)}px repeat(${String(heatmap.days.length)}, ${dayTrack})`
	);

	// Derived (not computed once) so the scale follows the heatmap prop, e.g.
	// when the member filter changes which participants are counted.
	const colorByCount = $derived.by(() => {
		const counts: Record<number, true> = {};
		for (const day of heatmap.runs) {
			for (const run of day) counts[run.free_count] = true;
		}
		const sorted = Object.keys(counts)
			.map(Number)
			.sort((a, b) => a - b);
		const map: Record<number, string> = {};
		// In the filter view nobody-free is white and the scale starts one shade
		// darker, so a single selected person's free slots still stand out.
		const ranked = filtered ? sorted.filter((count) => count > 0) : sorted;
		const shift = filtered ? 1 : 0;
		ranked.forEach((count, i) => {
			map[count] = PALETTE[Math.min(i + shift, PALETTE.length - 1)];
		});
		return map;
	});

	function runColor(run: AvailabilityRun): string {
		return colorByCount[run.free_count] ?? 'bg-white';
	}

	function addMinutesUtc(ts: string, minutes: number): string {
		const iso = DateTime.fromISO(ts, { zone: 'utc' })
			.plus({ minutes })
			.toISO({ suppressMilliseconds: true });
		return iso ?? ts;
	}

	// Minute offset (from viewer-local midnight of `dayIndex`) of a UTC timestamp,
	// or null when it falls outside that day column.
	function minutesFromDayStart(ts: string, dayStart: string): number | null {
		const dt = DateTime.fromISO(ts, { zone: 'utc' });
		const ds = DateTime.fromISO(dayStart, { zone: 'utc' });
		if (!dt.isValid || !ds.isValid) return null;
		return Math.round(dt.diff(ds, 'minutes').minutes);
	}

	// Render an interval [startTs,endTs] within a day column, returning
	// { top, height } in pixels, or null when it doesn't intersect the day.
	function intervalGeometry(
		startTs: string,
		endTs: string,
		dayStart: string
	): { top: number; height: number } | null {
		let s = minutesFromDayStart(startTs, dayStart);
		let e = minutesFromDayStart(endTs, dayStart);
		if (s === null || e === null) return null;
		if (s < 0) s = 0;
		if (e > 24 * 60) e = 24 * 60;
		if (e <= s) return null;
		return { top: s * PX_PER_MIN, height: (e - s) * PX_PER_MIN };
	}

	function snap(minute: number): number {
		return Math.round(minute / SNAP) * SNAP;
	}

	function clamp(minute: number): number {
		return Math.max(0, Math.min(24 * 60, minute));
	}

	// Convert a pointer clientY to a minute offset within a specific column.
	function clientToMinute(clientY: number, dayEl: HTMLElement): number {
		const rect = dayEl.getBoundingClientRect();
		return (clientY - rect.top) / PX_PER_MIN;
	}

	// Resolve the day column element under a pointer.
	function dayElementFromPoint(
		clientX: number,
		clientY: number
	): { el: HTMLElement; day: number } | null {
		const el = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-day]');
		const dayAttr = el?.dataset.day;
		if (!el || dayAttr === undefined) return null;
		return { el, day: Number(dayAttr) };
	}

	// Resolve the day column element from a pointer event target (used for the
	// per-slot drag handlers, whose event target is inside the day column).
	function dayEl(e: PointerEvent): HTMLElement {
		return (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-day]') as HTMLElement;
	}

	// --- Editing drag state ---
	// Mode: 'create' (drag a new slot), 'move' (drag a slot body), 'resize-start'|'resize-end'.
	// `el` is the day column the drag started on, used to resolve pointer minute
	// offsets reliably without hit-testing mid-drag.
	type Drag =
		| {
				mode: 'create';
				day: number;
				el: HTMLElement;
				anchor: number;
				current: number;
				base: [string, string][];
		  }
		| {
				mode: 'move';
				day: number;
				el: HTMLElement;
				slot: [string, string];
				index: number;
				grabMin: number;
				base: [string, string][];
		  }
		| {
				mode: 'resize';
				day: number;
				el: HTMLElement;
				slot: [string, string];
				index: number;
				edge: 'start' | 'end';
				base: [string, string][];
		  };
	let drag = $state<Drag | null>(null);
	let activeSlot = $state<number | null>(null);
	// Live preview of a slot being created by a drag (not yet committed).
	let createPreview = $state<{ day: number; s: number; e: number } | null>(null);

	function todayStartUtc(day: number): string {
		return heatmap.days[day]?.start_ts ?? '';
	}

	// Replace `slots` at `index` with a new interval, or insert when index === -1.
	function commit(newList: [string, string][]): void {
		onSlotsChange(newList);
	}

	function beginCreate(day: number, el: HTMLElement, minute: number): void {
		activeSlot = null;
		const base = [...slots];
		const m = snap(clamp(minute));
		drag = { mode: 'create', day, el, anchor: m, current: m, base };
		createPreview = { day, s: m, e: m };
	}

	function beginMove(day: number, el: HTMLElement, index: number, minute: number): void {
		const slot = slots[index];
		const sMin = minutesFromDayStart(slot[0], todayStartUtc(day)) ?? 0;
		activeSlot = index;
		drag = { mode: 'move', day, el, slot, index, grabMin: minute - sMin, base: [...slots] };
	}

	function beginResize(day: number, el: HTMLElement, index: number, edge: 'start' | 'end'): void {
		const slot = slots[index];
		activeSlot = index;
		drag = { mode: 'resize', day, el, slot, index, edge, base: [...slots] };
	}

	function updateDrag(clientY: number): void {
		if (!drag) return;
		const minute = clientToMinute(clientY, drag.el);
		const snapped = snap(clamp(minute));
		const next = [...drag.base];
		if (drag.mode === 'create') {
			drag.current = snapped;
			createPreview = {
				day: drag.day,
				s: Math.min(drag.anchor, snapped),
				e: Math.max(drag.anchor, snapped)
			};
		} else if (drag.mode === 'move') {
			const day = drag.day;
			const [origS, origE] = drag.slot;
			const sMin = minutesFromDayStart(origS, todayStartUtc(day)) ?? 0;
			const eMin = minutesFromDayStart(origE, todayStartUtc(day)) ?? 0;
			const len = eMin - sMin;
			// Clamp to the day and avoid overlapping other custom slots.
			const newS = clampMoveToFree(drag.index, snapped - drag.grabMin, len, drag.base, day);
			next[drag.index] = [
				addMinutesUtc(todayStartUtc(day), newS),
				addMinutesUtc(todayStartUtc(day), newS + len)
			];
			commit(next);
		} else {
			// resize
			const day = drag.day;
			const [origS, origE] = drag.slot;
			const sMin = minutesFromDayStart(origS, todayStartUtc(day)) ?? 0;
			const eMin = minutesFromDayStart(origE, todayStartUtc(day)) ?? 0;
			if (drag.edge === 'start') {
				const newS = clampResizeStart(drag.index, snapped, eMin, drag.base, day);
				next[drag.index] = [
					addMinutesUtc(todayStartUtc(day), newS),
					addMinutesUtc(todayStartUtc(day), eMin)
				];
			} else {
				const newE = clampResizeEnd(drag.index, sMin, snapped, drag.base, day);
				next[drag.index] = [
					addMinutesUtc(todayStartUtc(day), sMin),
					addMinutesUtc(todayStartUtc(day), newE)
				];
			}
			commit(next);
		}
	}

	// Collect the minute ranges of the other custom slots on a day, from a slot
	// snapshot (so a slot being dragged doesn't collide with itself).
	function othersFrom(
		base: [string, string][],
		index: number,
		day: number
	): { s: number; e: number }[] {
		const dayStart = todayStartUtc(day);
		const others: { s: number; e: number }[] = [];
		for (let i = 0; i < base.length; i++) {
			if (i === index) continue;
			const [os, oe] = base[i];
			const osMin = minutesFromDayStart(os, dayStart);
			const oeMin = minutesFromDayStart(oe, dayStart);
			if (osMin === null || oeMin === null) continue;
			others.push({ s: osMin, e: oeMin });
		}
		return others;
	}

	// Move: keep length `len`, choose a start in [0, 1440-len] that stays inside
	// the day and does not overlap other custom slots.
	function clampMoveToFree(
		index: number,
		proposedStart: number,
		len: number,
		base: [string, string][],
		day: number
	): number {
		const others = othersFrom(base, index, day);
		let s = Math.max(0, Math.min(24 * 60 - len, proposedStart));
		if (!collides(s, s + len, others)) return s;
		for (let d = SNAP; d < 24 * 60; d += SNAP) {
			if (s - d >= 0 && !collides(s - d, s - d + len, others)) return s - d;
			if (s + d <= 24 * 60 - len && !collides(s + d, s + d + len, others)) return s + d;
		}
		return s;
	}

	// Resize the start edge (end fixed at `end`): clamp start to [0, end) so the
	// slot stays in the day and does not overlap any other slot ending before it.
	function clampResizeStart(
		index: number,
		proposedStart: number,
		end: number,
		base: [string, string][],
		day: number
	): number {
		const others = othersFrom(base, index, day).filter((o) => o.e <= end);
		let s = Math.max(0, Math.min(end - 1, proposedStart));
		for (const o of others) if (s < o.e) s = o.e;
		return s;
	}

	// Resize the end edge (start fixed at `start`): clamp end to (start, 1440] so
	// the slot stays in the day and does not overlap any other slot after it.
	function clampResizeEnd(
		index: number,
		start: number,
		proposedEnd: number,
		base: [string, string][],
		day: number
	): number {
		const others = othersFrom(base, index, day).filter((o) => o.s >= start);
		let e = Math.max(start + 1, Math.min(24 * 60, proposedEnd));
		for (const o of others) if (e > o.s) e = o.s;
		return e;
	}

	function collides(c: number, e: number, others: { s: number; e: number }[]): boolean {
		return others.some((o) => c < o.e && o.s < e);
	}

	// Fit a candidate created range [s,e) into the day without overlapping other
	// custom slots, shifting it by 15-min steps toward the nearest free space.
	function fitFree(s: number, e: number, others: { s: number; e: number }[]): [number, number] {
		s = clamp(s);
		e = clamp(e);
		if (!collides(s, e, others)) return [s, e];
		for (let d = SNAP; d < 24 * 60; d += SNAP) {
			const a = [s - d, e - d] as [number, number];
			if (a[0] >= 0 && !collides(a[0], a[1], others)) return a;
			const b = [s + d, e + d] as [number, number];
			if (b[1] <= 24 * 60 && !collides(b[0], b[1], others)) return b;
		}
		return [s, e];
	}

	function otherSlotsOnDay(day: number, excludeIndex: number): { s: number; e: number }[] {
		const dayStart = todayStartUtc(day);
		const others: { s: number; e: number }[] = [];
		for (let i = 0; i < slots.length; i++) {
			if (i === excludeIndex) continue;
			const [os, oe] = slots[i];
			const osMin = minutesFromDayStart(os, dayStart);
			const oeMin = minutesFromDayStart(oe, dayStart);
			if (osMin === null || oeMin === null) continue;
			others.push({ s: osMin, e: oeMin });
		}
		return others;
	}

	// --- Finalize drag ---
	let finalizeDrag = $state<{
		day: number;
		el: HTMLElement;
		anchorMin: number;
		currentMin: number;
	} | null>(null);

	function beginSelect(day: number, el: HTMLElement, minute: number): void {
		if (!selectable) return;
		finalizeDrag = { day, el, anchorMin: clamp(minute), currentMin: clamp(minute) };
	}

	function updateSelect(clientY: number): void {
		if (!selectable || !finalizeDrag) return;
		finalizeDrag.currentMin = clamp(clientToMinute(clientY, finalizeDrag.el));
	}

	function endSelect(): void {
		if (!selectable || !finalizeDrag) return;
		const { day, anchorMin, currentMin } = finalizeDrag;
		finalizeDrag = null;
		const s = Math.min(anchorMin, currentMin);
		const e = Math.max(anchorMin, currentMin);
		if (e <= s) return;
		const dayStart = todayStartUtc(day);
		onSelectRange(addMinutesUtc(dayStart, s), addMinutesUtc(dayStart, e));
	}

	// --- Pointer routing ---
	function handlePointerDown(e: PointerEvent): void {
		const hit = dayElementFromPoint(e.clientX, e.clientY);
		if (!hit) return;
		const minute = clientToMinute(e.clientY, hit.el);
		if (editing) {
			beginCreate(hit.day, hit.el, minute);
		} else {
			beginSelect(hit.day, hit.el, minute);
		}
	}

	function handlePointerMove(e: PointerEvent): void {
		if (editing && drag) {
			// Track against the day column the drag started on, not the element
			// currently under the pointer (which may be a child or a sticky overlay).
			updateDrag(e.clientY);
			onHover(null);
			return;
		}
		if (selectable && finalizeDrag) {
			updateSelect(e.clientY);
			onHover(null);
			return;
		}
		// Hover for the read/finalize view tooltip.
		const hit = dayElementFromPoint(e.clientX, e.clientY);
		if (hit) {
			const minute = clientToMinute(e.clientY, hit.el);
			onHover({
				day: hit.day,
				start_minute: Math.max(0, Math.floor(minute)),
				end_minute: Math.min(24 * 60, Math.ceil(minute) + 1)
			});
		} else {
			onHover(null);
		}
	}

	function handlePointerUp(): void {
		if (editing && drag) {
			if (drag.mode === 'create') {
				const { day, anchor, current } = drag;
				let s = Math.min(anchor, current);
				let e = Math.max(anchor, current);
				if (e - s < SNAP) {
					// Single click (no drag): create a 30-minute slot.
					s = clamp(anchor);
					e = clamp(anchor + CLICK_SLOT);
				}
				const [fitS, fitE] = fitFree(s, e, otherSlotsOnDay(day, -1));
				if (fitE > fitS) {
					const base = [...slots];
					base.push([
						addMinutesUtc(todayStartUtc(day), fitS),
						addMinutesUtc(todayStartUtc(day), fitE)
					]);
					commit(base);
				}
			}
			drag = null;
			createPreview = null;
		}
		endSelect();
	}

	function handleDayLeave(): void {
		if (!drag && !finalizeDrag) onHover(null);
	}

	// Stop the page scrolling under the finger while dragging on touch.
	$effect(() => {
		if (!editing && !selectable) return;
		const block = (e: TouchEvent) => {
			if (drag || finalizeDrag) e.preventDefault();
		};
		window.addEventListener('touchmove', block, { passive: false });
		return () => {
			window.removeEventListener('touchmove', block);
		};
	});

	// Auto-scroll to a newly finalized meeting.
	let scrolledFinalized = $state<string | null>(null);
	$effect(() => {
		const start = finalizedStart;
		if (!start || start === scrolledFinalized) return;
		scrolledFinalized = start;
		const el = document.querySelector<HTMLElement>(`[data-finalized="${start}"]`);
		el?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
	});

	// Close the exact-time popup with Escape.
	$effect(() => {
		if (activeSlot === null) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				activeSlot = null;
			}
		};
		window.addEventListener('keydown', onKey);
		return () => {
			window.removeEventListener('keydown', onKey);
		};
	});

	const hourLabels = Array.from({ length: 25 }, (_, h) => h);

	function fmtHHMM(minute: number): string {
		const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(minute)));
		return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
	}

	function parseHHMM(value: string): number | null {
		const m = /^(\d{1,2}):(\d{2})$/.exec(value);
		if (!m) return null;
		const h = Number(m[1]);
		const min = Number(m[2]);
		if (h < 0 || h > 23 || min < 0 || min > 59) return null;
		return h * 60 + min;
	}

	// Resolve the active custom slot into its day column and local minute offsets,
	// so an exact-time editor can be shown.
	let activeEditor = $derived.by(() => {
		if (activeSlot === null) return null;
		const slot = slots[activeSlot];
		for (let d = 0; d < heatmap.days.length; d++) {
			const sMin = minutesFromDayStart(slot[0], heatmap.days[d].start_ts);
			if (sMin !== null && sMin >= 0 && sMin < 24 * 60) {
				const eMin = minutesFromDayStart(slot[1], heatmap.days[d].start_ts) ?? sMin;
				return { day: d, sMin, eMin };
			}
		}
		return null;
	});

	function setActiveStart(minute: number): void {
		if (activeSlot === null || !activeEditor) return;
		const dayStart = todayStartUtc(activeEditor.day);
		const newS = clampResizeStart(activeSlot, minute, activeEditor.eMin, slots, activeEditor.day);
		const next = [...slots];
		next[activeSlot] = [addMinutesUtc(dayStart, newS), addMinutesUtc(dayStart, activeEditor.eMin)];
		commit(next);
	}

	function setActiveEnd(minute: number): void {
		if (activeSlot === null || !activeEditor) return;
		const dayStart = todayStartUtc(activeEditor.day);
		const newE = clampResizeEnd(activeSlot, activeEditor.sMin, minute, slots, activeEditor.day);
		const next = [...slots];
		next[activeSlot] = [addMinutesUtc(dayStart, activeEditor.sMin), addMinutesUtc(dayStart, newE)];
		commit(next);
	}
</script>

<svelte:window
	onpointerup={handlePointerUp}
	onpointercancel={() => {
		drag = null;
		finalizeDrag = null;
		createPreview = null;
	}}
/>

{#if editing && activeEditor}
	<!-- Popup for editing the exact time / deleting a custom slot -->
	<div class="fixed inset-0 z-50">
		<button
			type="button"
			aria-label="Close editor"
			class="absolute inset-0 bg-black/30"
			onclick={() => (activeSlot = null)}
		></button>
		<div class="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
			<div class="pointer-events-auto w-full max-w-xs rounded-lg bg-white p-4 shadow-xl">
				<div class="mb-3 flex items-center justify-between">
					<h3 class="text-sm font-semibold text-gray-900">Edit unavailable slot</h3>
					<button
						type="button"
						class="text-gray-400 hover:text-gray-600"
						onclick={() => (activeSlot = null)}
						aria-label="Close"
					>
						✕
					</button>
				</div>
				<p class="mb-3 text-xs text-gray-500">{heatmap.days[activeEditor.day]?.label}</p>
				<div class="mb-3 grid grid-cols-2 gap-3">
					<label class="block">
						<span class="mb-1 block text-xs font-medium text-gray-700">Start</span>
						<input
							type="time"
							value={fmtHHMM(activeEditor.sMin)}
							onchange={(e) => {
								const m = parseHHMM(e.currentTarget.value);
								if (m !== null) setActiveStart(m);
							}}
							class="block w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
						/>
					</label>
					<label class="block">
						<span class="mb-1 block text-xs font-medium text-gray-700">End</span>
						<input
							type="time"
							value={fmtHHMM(activeEditor.eMin)}
							onchange={(e) => {
								const m = parseHHMM(e.currentTarget.value);
								if (m !== null) setActiveEnd(m);
							}}
							class="block w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
						/>
					</label>
				</div>
				<div class="flex items-center justify-between">
					<button
						type="button"
						class="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700"
						onclick={() => {
							const base = [...slots];
							base.splice(activeSlot ?? 0, 1);
							activeSlot = null;
							commit(base);
						}}
					>
						Delete
					</button>
					<button
						type="button"
						class="rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-700"
						onclick={() => (activeSlot = null)}
					>
						Done
					</button>
				</div>
			</div>
		</div>
	</div>
{/if}

<div
	role="presentation"
	class="grow overflow-auto {editing ? 'select-none' : ''}"
	style="max-height: 70vh; scrollbar-gutter: stable;"
	onpointerdown={handlePointerDown}
	onpointermove={handlePointerMove}
>
	<div style="width: {fullWidth ? 'max-content' : '100%'}">
		<div
			class="grid"
			style="grid-template-columns: {gridTemplate}; grid-template-rows: {HEADER_H}px auto;"
		>
			<!-- Corner cell -->
			<div
				class="sticky z-30 border-r border-b border-gray-200 bg-white"
				style="top: 0; left: 0; height: {HEADER_H}px"
			></div>

			<!-- Date headers -->
			{#each heatmap.days as day (day.date)}
				<div
					class="sticky z-20 border-b border-gray-200 bg-white px-1 text-center text-xs font-medium text-gray-500"
					style="top: 0; height: {HEADER_H}px; grid-row: 1"
				>
					{day.label}
				</div>
			{/each}

			<!-- Time axis -->
			<div
				class="sticky z-10 border-r border-gray-200 bg-white"
				style="left: 0; grid-row: 2; height: {DAY_PX}px; grid-column: 1"
			>
				{#each hourLabels as h (h)}
					{@const label = h === 24 ? '24:00' : `${String(h).padStart(2, '0')}:00`}
					{@const top = h * 60 * PX_PER_MIN}
					<div
						class="absolute -translate-y-1/2 pr-2 text-right text-[10px] text-gray-400"
						style="top: {top}px; width: {TIME_W - 4}px"
					>
						{label}
					</div>
				{/each}
			</div>
			{#each heatmap.days as day, d (day.date)}
				<div
					data-day={d}
					role="presentation"
					class="relative border-r border-gray-100 bg-white"
					style="grid-row: 2; grid-column: {d + 2}; height: {DAY_PX}px"
					onpointerleave={handleDayLeave}
				>
					<!-- Hour grid lines -->
					{#each hourLabels as h (h)}
						{#if h < 24}
							<div
								class="absolute inset-x-0 border-t {h % 6 === 0
									? 'border-gray-300'
									: 'border-gray-100'}"
								style="top: {h * 60 * PX_PER_MIN}px"
							></div>
						{/if}
					{/each}

					<!-- Read view: availability band -->
					{#if !editing}
						{#each heatmap.runs[d] as run (run.start_minute)}
							<div
								class="absolute inset-x-0 {runColor(run)}"
								style="top: {run.start_minute * PX_PER_MIN}px; height: {run.minutes * PX_PER_MIN}px"
							></div>
						{/each}
					{/if}

					<!-- Editing view: read-only layers (calendar + sleep) -->
					{#if editing}
						{#each heatmap.layers as layer (layer.id)}
							{#if layer.readonly}
								{#each layer.blocks as block (block[0] + block[1])}
									{@const geom = intervalGeometry(block[0], block[1], day.start_ts)}
									{#if geom}
										<div
											class="absolute inset-x-0 {layer.color} opacity-80"
											style="top: {geom.top}px; height: {geom.height}px"
										></div>
									{/if}
								{/each}
							{/if}
						{/each}
					{/if}

					<!-- Editing view: custom unavailability slots -->
					{#if editing}
						{#each slots as slot, i (slot[0] + slot[1])}
							{@const geom = intervalGeometry(slot[0], slot[1], day.start_ts)}
							{#if geom}
								<div
									class="absolute inset-x-0 flex cursor-grab items-center rounded bg-indigo-500 {activeSlot ===
									i
										? 'ring-2 ring-indigo-800'
										: 'hover:ring-2 hover:ring-indigo-700'}"
									style="top: {geom.top}px; height: {geom.height}px"
									role="button"
									tabindex="0"
									onpointerdown={(e) => {
										if (e.button !== 0) return;
										e.stopPropagation();
										beginMove(d, dayEl(e), i, clientToMinute(e.clientY, dayEl(e)));
									}}
								>
									<button
										type="button"
										aria-label="Resize start of unavailable slot"
										class="h-full w-1.5 cursor-ns-resize bg-indigo-700"
										onpointerdown={(e) => {
											if (e.button !== 0) return;
											e.stopPropagation();
											beginResize(d, dayEl(e), i, 'start');
										}}
									></button>
									<div class="flex-1"></div>
									<button
										type="button"
										aria-label="Resize end of unavailable slot"
										class="h-full w-1.5 cursor-ns-resize bg-indigo-700"
										onpointerdown={(e) => {
											if (e.button !== 0) return;
											e.stopPropagation();
											beginResize(d, dayEl(e), i, 'end');
										}}
									></button>
								</div>
							{/if}
						{/each}
					{/if}

					<!-- Create-drag preview -->
					{#if editing && createPreview && createPreview.day === d && createPreview.e > createPreview.s}
						<div
							class="pointer-events-none absolute inset-x-0 rounded bg-indigo-400/70 ring-2 ring-indigo-600"
							style="top: {createPreview.s * PX_PER_MIN}px; height: {(createPreview.e -
								createPreview.s) *
								PX_PER_MIN}px"
						></div>
					{/if}

					<!-- Finalize selection highlight -->
					{#if selectable && finalizeDrag && finalizeDrag.day === d}
						{@const s = Math.min(finalizeDrag.anchorMin, finalizeDrag.currentMin)}
						{@const e = Math.max(finalizeDrag.anchorMin, finalizeDrag.currentMin)}
						{#if e > s}
							<div
								class="pointer-events-none absolute inset-x-0 bg-indigo-600/40 ring-2 ring-indigo-500"
								style="top: {s * PX_PER_MIN}px; height: {(e - s) * PX_PER_MIN}px"
							></div>
						{/if}
					{/if}

					<!-- Selected (finalize mode) highlight -->
					{#if selectedStart}
						{@const selGeom = intervalGeometry(
							selectedStart,
							selectedEnd ?? addMinutesUtc(selectedStart, 1),
							day.start_ts
						)}
						{#if selGeom && selGeom.height > 0}
							<div
								class="pointer-events-none absolute inset-x-0 bg-indigo-600/30 ring-2 ring-indigo-500"
								style="top: {selGeom.top}px; height: {Math.max(selGeom.height, 6)}px"
							></div>
						{/if}
					{/if}

					<!-- Finalized meeting block -->
					{#if finalizedStart && finalizedEnd}
						{@const finGeom = intervalGeometry(finalizedStart, finalizedEnd, day.start_ts)}
						{#if finGeom && finGeom.height > 0}
							<div
								data-finalized={finalizedStart}
								class="absolute inset-x-0 bg-blue-600/50 ring-2 ring-blue-500"
								style="top: {finGeom.top}px; height: {Math.max(finGeom.height, 6)}px"
							></div>
						{/if}
					{/if}
				</div>
			{/each}
		</div>
	</div>
</div>
