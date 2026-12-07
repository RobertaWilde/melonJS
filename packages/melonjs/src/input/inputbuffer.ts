import { GAME_BEFORE_UPDATE, on } from "../system/event.ts";

/**
 * One slot of an {@link InputBuffer}: an input remembered for a number of
 * frames, with the frame it was pressed on and whether a combo step has
 * already consumed it.
 *
 * A slot is reused once its input has left the window or been consumed, so a
 * running game allocates nothing: the buffer keeps a fixed pool of them.
 */
export interface BufferedInput {
	/** the action or key code the caller gave the buffer */
	input: string | number;
	/** frame on which the input was pressed, 0-based from buffer creation */
	frame: number;
	/** index of the buffer slot holding this entry */
	slot: number;
	/** true once {@link InputBuffer#consume} has matched and taken it */
	consumed: boolean;
}

/**
 * Construction options for an {@link InputBuffer}.
 */
export interface InputBufferOptions {
	/**
	 * how many frames a pressed input stays matchable, including the frame
	 * it was pressed on. `0` disables buffering: an input is matchable only
	 * on its own frame and is pruned on the next one.
	 * @default 8
	 */
	window?: number;
	/**
	 * maximum number of inputs the buffer holds. When it is full a new
	 * input evicts the oldest slot, and the eviction counts in
	 * {@link InputBufferStats.overflowed}.
	 * @default 16
	 */
	capacity?: number;
	/**
	 * advance the frame and prune expired inputs automatically on every
	 * engine update. Set `false` to drive the buffer by hand with
	 * {@link InputBuffer#update}, which keeps frame logic deterministic in
	 * tests.
	 * @default true
	 */
	autoUpdate?: boolean;
}

/**
 * Window statistics for an {@link InputBuffer}. Counters only grow until
 * {@link InputBuffer#resetStats} clears them; pruning the window does not.
 */
export interface InputBufferStats {
	/** inputs pressed into the buffer, including ones later evicted */
	pressed: number;
	/** inputs pruned because their window had elapsed */
	expired: number;
	/** inputs evicted because the buffer was full */
	overflowed: number;
	/** successful {@link InputBuffer#consume} matches */
	consumed: number;
	/** {@link InputBuffer#consume} calls that found nothing to take */
	missed: number;
	/** inputs pruned after they had been consumed */
	consumedThenPruned: number;
}

const DEFAULT_WINDOW = 8;
const DEFAULT_CAPACITY = 16;

/**
 * A frame-window input buffer for strict, frame-based combo chains.
 *
 * Fighting-game combos break when a step is sampled one frame late: the press
 * happened, but `isKeyPressed` no longer sees it. An `InputBuffer` remembers
 * each press for `window` frames, so the next combo step can match a press
 * made slightly early instead of dropping the chain. Every entry records its
 * input, its frame, its slot and whether it was consumed; the table is
 * pruned on every frame update, before the game makes its next judgement.
 *
 * Presses usually come from an `event.KEYDOWN` listener (which cannot miss a
 * press the way a per-frame poll can):
 *
 * ```js
 * import { event, input } from "melonjs";
 *
 * const buffer = new input.InputBuffer({ window: 6 });
 * event.on(event.KEYDOWN, (action) => buffer.push(action));
 *
 * // in the fighter's update(), before each combo judgement
 * if (buffer.consume("punch")) {
 *     // start or continue the combo, even if the press was a few
 *     // frames early
 * }
 * ```
 *
 * The buffer is a fixed-size ring of preallocated slots: pushing, updating
 * and consuming allocate nothing after construction. A default
 * auto-updating instance is exported as {@link inputBuffer}.
 * @category Input
 */
export class InputBuffer {
	readonly window: number;
	readonly capacity: number;

	/** current frame, advanced once per {@link InputBuffer#update} */
	frame: number;

	private readonly slots: BufferedInput[];
	/** index of the oldest live slot; valid only when `length > 0` */
	private head: number;
	/** number of live slots */
	private size: number;

	private readonly statsTable: InputBufferStats = {
		pressed: 0,
		expired: 0,
		overflowed: 0,
		consumed: 0,
		missed: 0,
		consumedThenPruned: 0,
	};

	/**
	 * @param [options] - window, capacity and auto-update settings
	 */
	constructor(options?: InputBufferOptions) {
		const windowSize = options?.window ?? DEFAULT_WINDOW;
		const capacity = options?.capacity ?? DEFAULT_CAPACITY;
		if (!Number.isInteger(windowSize) || windowSize < 0) {
			throw new Error("InputBuffer: window must be a non-negative integer");
		}
		if (!Number.isInteger(capacity) || capacity <= 0) {
			throw new Error("InputBuffer: capacity must be a positive integer");
		}

		this.window = windowSize;
		this.capacity = capacity;
		this.frame = 0;
		this.head = 0;
		this.size = 0;
		this.slots = [];
		for (let slot = 0; slot < capacity; slot++) {
			this.slots.push({
				input: "",
				frame: 0,
				slot,
				consumed: false,
			});
		}

		if (options?.autoUpdate ?? true) {
			// bind: the event bus invokes handlers with no receiver
			on(GAME_BEFORE_UPDATE, this.handleFrame.bind(this));
		}
	}

	/** event-bus hook: the timestamp the loop passes is irrelevant to frame counting */
	private handleFrame(): void {
		this.update();
	}

	/**
	 * Advance to the next frame and prune the table: every slot whose input
	 * has left the window, or was already consumed, is dropped. This runs
	 * before each engine update for an auto-updating buffer, so the table a
	 * combo judgement reads never holds an entry from a past window.
	 * @param [options] - frame jump options
	 * @param [options.frame] - jump to this explicit frame number, which
	 * must not go backwards; without it the buffer advances by exactly one
	 * frame. It is an object because an auto-updating buffer is also an
	 * event-bus handler, whose first argument is a millisecond timestamp
	 * @returns the number of slots pruned
	 */
	update(options?: { frame: number }): number {
		const nextFrame = options?.frame ?? this.frame + 1;
		if (nextFrame < this.frame) {
			throw new Error(
				`InputBuffer: frame cannot go backwards (${this.frame} -> ${nextFrame})`,
			);
		}
		this.frame = nextFrame;
		return this.prune();
	}

	/** drop slots outside the window or already consumed */
	private prune(): number {
		let pruned = 0;
		while (this.size > 0) {
			const oldest = this.slots[this.head];
			const age = this.frame - oldest.frame;
			if (age <= this.window && !oldest.consumed) {
				break;
			}
			if (oldest.consumed) {
				this.statsTable.consumedThenPruned++;
			} else {
				this.statsTable.expired++;
			}
			oldest.input = "";
			oldest.frame = 0;
			oldest.consumed = false;
			this.head = (this.head + 1) % this.capacity;
			this.size--;
			pruned++;
		}
		return pruned;
	}

	/**
	 * Press an input into the buffer on the current frame. Two presses of
	 * the same input are separate slots: the second does not replace the
	 * first. When the buffer is full the oldest slot is evicted and counted
	 * in {@link InputBufferStats.overflowed}.
	 * @param input - the action name or key code pressed
	 * @returns the slot holding the new entry
	 */
	push(input: string | number): BufferedInput {
		// refresh the table first, so a freed slot is reused before evicting
		this.prune();

		let slot: number;
		if (this.size < this.capacity) {
			slot = (this.head + this.size) % this.capacity;
		} else {
			// full: evict the oldest slot, then reuse it at the tail
			slot = this.head;
			const evicted = this.slots[slot];
			if (evicted.consumed) {
				this.statsTable.consumedThenPruned++;
			} else {
				this.statsTable.expired++;
			}
			this.statsTable.overflowed++;
			this.head = (this.head + 1) % this.capacity;
			this.size--;
		}

		const entry = this.slots[slot];
		entry.input = input;
		entry.frame = this.frame;
		entry.consumed = false;
		this.size++;
		this.statsTable.pressed++;
		return entry;
	}

	/**
	 * Match and consume the oldest unconsumed entry for an input still in
	 * its window. A matched entry is marked consumed and pruned on the next
	 * frame update, so one press drives at most one combo step.
	 * @param input - the action name or key code to match; omit to take the
	 * oldest buffered input whatever it is
	 * @returns the consumed entry, or `null` when nothing matched
	 */
	consume(input?: string | number): BufferedInput | null {
		this.prune();
		for (let offset = 0; offset < this.size; offset++) {
			const index = (this.head + offset) % this.capacity;
			const entry = this.slots[index];
			if (!entry.consumed && (input === undefined || entry.input === input)) {
				entry.consumed = true;
				this.statsTable.consumed++;
				return entry;
			}
		}
		this.statsTable.missed++;
		return null;
	}

	/**
	 * Read the oldest unconsumed, in-window entry for an input without
	 * consuming it.
	 * @param input - the action name or key code to match; omit for the
	 * oldest buffered input whatever it is
	 * @returns the matching entry, or `null`
	 */
	peek(input?: string | number): BufferedInput | null {
		this.prune();
		for (let offset = 0; offset < this.size; offset++) {
			const index = (this.head + offset) % this.capacity;
			const entry = this.slots[index];
			if (!entry.consumed && (input === undefined || entry.input === input)) {
				return entry;
			}
		}
		return null;
	}

	/**
	 * The live input–frame–slot–consumed table, oldest first. Each item is a
	 * copy, so reading it cannot mutate the buffer; consumed entries still in
	 * the table (they leave on the next frame update) are included with
	 * `consumed: true`.
	 */
	get entries(): BufferedInput[] {
		this.prune();
		const table: BufferedInput[] = [];
		for (let offset = 0; offset < this.size; offset++) {
			const index = (this.head + offset) % this.capacity;
			const entry = this.slots[index];
			table.push({
				input: entry.input,
				frame: entry.frame,
				slot: entry.slot,
				consumed: entry.consumed,
			});
		}
		return table;
	}

	/** number of entries currently held, including consumed ones not yet pruned */
	get length(): number {
		return this.size;
	}

	/**
	 * Window statistics since creation or the last {@link InputBuffer#resetStats}.
	 */
	get stats(): InputBufferStats {
		return this.statsTable;
	}

	/** set every statistic counter back to zero without touching the table */
	resetStats(): void {
		this.statsTable.pressed = 0;
		this.statsTable.expired = 0;
		this.statsTable.overflowed = 0;
		this.statsTable.consumed = 0;
		this.statsTable.missed = 0;
		this.statsTable.consumedThenPruned = 0;
	}

	/** drop every buffered input; the statistics are left untouched */
	clear(): void {
		for (let offset = 0; offset < this.size; offset++) {
			const index = (this.head + offset) % this.capacity;
			const entry = this.slots[index];
			entry.input = "";
			entry.frame = 0;
			entry.consumed = false;
		}
		this.head = 0;
		this.size = 0;
	}
}

/**
 * The default frame-window input buffer, advanced automatically before every
 * engine update. Create a separate `new InputBuffer({ autoUpdate: false })`
 * for a buffer whose frames tests or a fixed-timestep system drive by hand.
 * @category Input
 */
export const inputBuffer: InputBuffer = new InputBuffer();
