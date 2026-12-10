/**
 * @category Input
 */
export type InputSequenceAction = string | number;

/**
 * One observed input in an {@link InputSequenceBuffer}.
 *
 * `sequence` is the order in which the buffer received the observation. It
 * is the stable tie-breaker when neither a caller-provided press order nor
 * an event timestamp distinguishes two observations.
 * @category Input
 */
export interface InputSequenceEntry<
	TAction extends InputSequenceAction = InputSequenceAction,
> {
	/** The bound action name or key code that produced the observation. */
	action: TAction;
	/** `true` for a press, `false` for a release. */
	pressed: boolean;
	/** The engine key code, when the observation came from a key or pointer binding. */
	keyCode?: number;
	/** The originating DOM event timestamp, in milliseconds. */
	timestamp?: number;
	/** The caller-known position in the real press sequence. */
	order?: number;
	/** Monotonic receive serial assigned by the buffer. */
	sequence: number;
	/** Optional pointer id, controller index, transport source or similar. */
	source?: string | number;
}

/**
 * The data accepted by {@link InputSequenceBuffer#push}.
 * @category Input
 */
export interface InputSequenceEvent<
	TAction extends InputSequenceAction = InputSequenceAction,
> {
	/** The bound action name or key code that produced the observation. */
	action: TAction;
	/** `true` for a press, `false` for a release. Defaults to `true`. */
	pressed?: boolean;
	/** The engine key code, when available. */
	keyCode?: number;
	/** The originating event timestamp, in milliseconds. */
	timestamp?: number;
	/** The caller-known position in the real press sequence. */
	order?: number;
	/** Optional source identifier. */
	source?: string | number;
}

/**
 * Construction options for an {@link InputSequenceBuffer}.
 * @category Input
 */
export interface InputSequenceOptions {
	/**
	 * Maximum number of observations retained. When the buffer is full, the
	 * oldest observation in press order is evicted after insertion.
	 * @default 256
	 */
	capacity?: number;
}

interface SequenceOrderKey {
	order?: number;
	timestamp?: number;
	sequence?: number;
}

const DEFAULT_CAPACITY = 256;

/**
 * Resolve the primary ordering key. An explicit press order wins, then the
 * event timestamp; observations without either key sort after dated ones.
 * @param event - ordering fields from an entry or raw event
 * @param receiveSequence - monotonic receive serial used as the final tie-breaker
 */
function sequenceOrderValue(
	event: SequenceOrderKey,
	receiveSequence: number,
): number {
	if (typeof event.order === "number" && Number.isFinite(event.order)) {
		return event.order;
	}
	if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) {
		return event.timestamp;
	}
	return Number.POSITIVE_INFINITY + receiveSequence;
}

/**
 * Compare two sequence entries by their real press order.
 *
 * The comparator is total: `order`, then `timestamp`, then the monotonic
 * receive serial. Equal ordering keys therefore never depend on object
 * identity, insertion position in the arrival batch, or wall-clock reading.
 * @param a - first entry
 * @param b - second entry
 * @returns negative when `a` is earlier, positive when later, zero only for
 * the same receive serial
 * @category Input
 */
export function compareInputSequence(
	a: Pick<InputSequenceEntry, "timestamp" | "sequence"> &
		Partial<Pick<InputSequenceEntry, "order">>,
	b: Pick<InputSequenceEntry, "timestamp" | "sequence"> &
		Partial<Pick<InputSequenceEntry, "order">>,
): number {
	const keyA = sequenceOrderValue(a, a.sequence);
	const keyB = sequenceOrderValue(b, b.sequence);
	if (keyA !== keyB) {
		return keyA - keyB;
	}
	return a.sequence - b.sequence;
}

/**
 * Return a deterministically ordered copy of raw input events.
 *
 * This is the pure replay path: calling it twice with the same array returns
 * the same order and never mutates the input. The final tie-breaker is the
 * original array index, so equal keys remain stable.
 * @param events - events in whatever arrival order they were recorded
 * @returns a new array ordered by press order
 * @category Input
 */
export function sortInputSequence<T extends SequenceOrderKey>(
	events: readonly T[],
): T[] {
	return events
		.map((event, index) => ({
			event,
			index,
			sequence: typeof event.sequence === "number" ? event.sequence : index,
		}))
		.sort((a, b) => {
			const keyA = sequenceOrderValue(a.event, a.sequence);
			const keyB = sequenceOrderValue(b.event, b.sequence);
			if (keyA !== keyB) {
				return keyA - keyB;
			}
			if (a.sequence !== b.sequence) {
				return a.sequence - b.sequence;
			}
			return a.index - b.index;
		})
		.map((item) => item.event);
}

/**
 * A bounded, insertion-sorted buffer for input events that can arrive out of
 * press order.
 *
 * Push observations as they arrive. A late event is inserted at its logical
 * position instead of being appended or discarded. Read the ordered batch once
 * per gameplay judgement with {@link InputSequenceBuffer#drainPresses} or
 * {@link InputSequenceBuffer#drain}.
 *
 * ```js
 * const sequence = new input.InputSequenceBuffer();
 *
 * // Event arrival order may be lightning, fire, ice even though the player
 * // pressed fire, ice, lightning.
 * sequence.push({ action: "lightning", timestamp: 30 });
 * sequence.push({ action: "fire", timestamp: 10 });
 * sequence.push({ action: "ice", timestamp: 20 });
 *
 * for (const press of sequence.drainPresses()) {
 *     castSkill(press.action); // fire, ice, lightning
 * }
 * ```
 *
 * For a transport or replay source that already knows the press position, pass
 * `order`; it takes precedence over `timestamp`. Creating two buffers and
 * pushing the same recorded sequence yields identical drained results.
 * @category Input
 */
export class InputSequenceBuffer<
	TAction extends InputSequenceAction = InputSequenceAction,
> {
	/** Maximum number of retained observations. */
	readonly capacity: number;

	private entries: InputSequenceEntry<TAction>[] = [];
	private nextSequence = 0;

	/**
	 * @param [options] - capacity option
	 */
	constructor(options: InputSequenceOptions = {}) {
		const capacity = options.capacity ?? DEFAULT_CAPACITY;
		if (!Number.isInteger(capacity) || capacity <= 0) {
			throw new Error(
				"InputSequenceBuffer: capacity must be a positive integer",
			);
		}
		this.capacity = capacity;
	}

	/**
	 * Record one input in arrival order and place it in press order.
	 *
	 * The event can be passed as an object or as positional arguments:
	 * `push(action, pressed?, keyCode?, timestamp?, order?)`.
	 * @param actionOrEvent - action or a complete event descriptor
	 * @param pressed - positional press flag, default `true`
	 * @param keyCode - positional engine key code
	 * @param timestamp - positional event timestamp
	 * @param order - positional real press order
	 * @returns the stored entry
	 */
	push(
		actionOrEvent: TAction | InputSequenceEvent<TAction>,
		pressed: boolean = true,
		keyCode?: number,
		timestamp?: number,
		order?: number,
	): InputSequenceEntry<TAction> {
		const event: InputSequenceEvent<TAction> =
			typeof actionOrEvent === "object"
				? actionOrEvent
				: {
						action: actionOrEvent,
						pressed,
					};

		if (typeof actionOrEvent !== "object") {
			if (keyCode !== undefined) {
				event.keyCode = keyCode;
			}
			if (timestamp !== undefined) {
				event.timestamp = timestamp;
			}
			if (order !== undefined) {
				event.order = order;
			}
		}

		const entry: InputSequenceEntry<TAction> = {
			action: event.action,
			pressed: event.pressed ?? true,
			sequence: this.nextSequence++,
		};
		if (event.keyCode !== undefined) {
			entry.keyCode = event.keyCode;
		}
		if (
			typeof event.timestamp === "number" &&
			Number.isFinite(event.timestamp)
		) {
			entry.timestamp = event.timestamp;
		}
		if (typeof event.order === "number" && Number.isFinite(event.order)) {
			entry.order = event.order;
		}
		if (event.source !== undefined) {
			entry.source = event.source;
		}

		let index = this.entries.length;
		while (
			index > 0 &&
			compareInputSequence(this.entries[index - 1], entry) > 0
		) {
			index--;
		}
		this.entries.splice(index, 0, entry);

		if (this.entries.length > this.capacity) {
			this.entries.splice(0, this.entries.length - this.capacity);
		}
		return entry;
	}

	/**
	 * Read the retained entries in press order without consuming them. The
	 * returned array is the live internal table; copy entries if the caller
	 * must retain them across later pushes or drains.
	 * @returns entries sorted oldest press first
	 */
	peek(): readonly InputSequenceEntry<TAction>[] {
		return this.entries;
	}

	/**
	 * Read every retained press and release in press order and clear the
	 * buffer.
	 * @returns the drained entries, oldest press first
	 */
	drain(): InputSequenceEntry<TAction>[] {
		return this.entries.splice(0, this.entries.length);
	}

	/**
	 * Read only press observations in press order and clear the whole buffer,
	 * including releases. This is the shape a skill or combo judgement uses:
	 * one quick tap is one press, and the order of presses decides the chain.
	 * @returns press entries, oldest press first
	 */
	drainPresses(): InputSequenceEntry<TAction>[] {
		const presses = this.entries.filter((entry) => entry.pressed);
		this.clear();
		return presses;
	}

	/** Drop every retained observation. */
	clear(): void {
		this.entries.length = 0;
	}

	/** Number of observations currently retained. */
	get length(): number {
		return this.entries.length;
	}
}

/**
 * The shared ordered input sequence fed by bound keyboard and pointer actions.
 * Games that need an isolated replay or a custom capacity can create their own
 * {@link InputSequenceBuffer} with `new input.InputSequenceBuffer()`.
 * @category Input
 */
export const actionSequence = new InputSequenceBuffer<InputSequenceAction>();

/** Alias for {@link actionSequence}. */
export const inputSequence = actionSequence;
