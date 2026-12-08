/**
 * A position that can be corrected in place: the `x` and `y` every renderable
 * has, and optionally a `z` for a 3D game.
 */
export interface PositionLike {
	/** the position on the horizontal axis */
	x: number;
	/** the position on the vertical axis */
	y: number;
	/** the position on the depth axis, for a 3D game */
	z?: number;
}

/**
 * An authoritative position received from a server, with whatever ordering
 * information the network protocol carries.
 */
export interface PositionSnapshot extends PositionLike {
	/**
	 * the authoritative tick or packet sequence this position belongs to.
	 * Once a sequence is known, a snapshot with a lower or equal sequence is
	 * stale: it is ignored rather than moving the character back to where it
	 * was before.
	 */
	sequence?: number;
	/**
	 * when the server recorded this position, in milliseconds. Used like
	 * {@link PositionSnapshot.sequence | sequence} when the protocol has a
	 * timestamp but no sequence number.
	 */
	time?: number;
}

/**
 * Settings for a {@link PositionSmoother}.
 */
export interface PositionSmootherSettings {
	/**
	 * how quickly the correction catches up, in 1/seconds: higher is snappier.
	 * The default, `8`, covers about 99.97% of the remaining error in one
	 * second, and behaves the same at every frame rate.
	 * @default 8
	 */
	smoothing?: number;
	/**
	 * the fastest the visible position may move to catch up, in units per
	 * second. `Infinity`, the default, lets the exponential correction set the
	 * pace; a finite value keeps a large network correction from looking like a
	 * teleport, at the cost of a longer catch-up.
	 * @default Infinity
	 */
	maxSpeed?: number;
	/**
	 * the distance, in units, at which the correction finishes by placing the
	 * position exactly on its target. It defaults to the tolerance a corrected
	 * character is allowed to keep, `0.05`.
	 * @default 0.05
	 */
	snapDistance?: number;
}

/** the default exponential catch-up rate, in 1/seconds */
const DEFAULT_SMOOTHING = 8;

/** the default distance at which the correction snaps to its target */
const DEFAULT_SNAP_DISTANCE = 0.05;

/**
 * whether a value is a real, finite number
 * @ignore
 * @internal
 */
function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * Move a position one frame closer to an authoritative target.
 *
 * The correction is exponential and monotonic: every step stays on the
 * straight line between the current position and the target, so it never
 * overshoots or reverses direction. The fraction covered in a step depends on
 * elapsed time, not on the frame rate, and the position is set exactly on the
 * target once the remaining error reaches `snapDistance`.
 *
 * When `maxSpeed` is finite, the step is capped at `maxSpeed * dt`. A cap only
 * changes how fast the line is walked; it cannot overshoot it either.
 * @param position - the position to correct, in place
 * @param target - the authoritative position
 * @param dt - elapsed time in **seconds**
 * @param smoothing - catch-up rate in 1/seconds
 * @param snapDistance - distance at which the target is reached exactly
 * @param maxSpeed - maximum catch-up speed in units/seconds, `Infinity` for no cap
 * @returns the remaining distance after the step, or `0` once it snapped
 * @ignore
 * @internal
 */
function smoothPosition(
	position: PositionLike,
	target: PositionLike,
	dt: number,
	smoothing: number,
	snapDistance: number,
	maxSpeed: number,
): number {
	const dx = target.x - position.x;
	const dy = target.y - position.y;
	const targetZ = isFiniteNumber(target.z) ? target.z : undefined;
	const writeZ = targetZ !== undefined && position.z !== undefined;
	const dz = writeZ && isFiniteNumber(position.z) ? targetZ - position.z : 0;
	const distanceSq = dx * dx + dy * dy + dz * dz;

	// a position poisoned by a local NaN must not stay poisoned: the
	// authoritative target is the only sane place left
	if (!(distanceSq >= 0)) {
		position.x = target.x;
		position.y = target.y;
		if (writeZ) {
			position.z = targetZ;
		}
		return 0;
	}

	const snapSq = snapDistance * snapDistance;
	if (distanceSq <= snapSq) {
		position.x = target.x;
		position.y = target.y;
		if (writeZ) {
			position.z = targetZ;
		}
		return 0;
	}

	const seconds = dt > 0 ? dt : 0;
	const alpha = smoothing > 0 ? 1 - Math.exp(-smoothing * seconds) : 0;
	let fraction = alpha;
	let distance = 0;

	if (maxSpeed !== Number.POSITIVE_INFINITY) {
		distance = Math.sqrt(distanceSq);
		const maximumStep = maxSpeed > 0 ? maxSpeed * seconds : 0;
		if (maximumStep < distance * alpha) {
			fraction = maximumStep / distance;
		}
	}

	position.x += dx * fraction;
	position.y += dy * fraction;
	if (writeZ && isFiniteNumber(position.z)) {
		position.z += dz * fraction;
	}

	const remainingSq = distanceSq * (1 - fraction) * (1 - fraction);
	if (remainingSq <= snapSq) {
		position.x = target.x;
		position.y = target.y;
		if (writeZ) {
			position.z = targetZ;
		}
		return 0;
	}

	return distance > 0 ? distance * (1 - fraction) : Math.sqrt(remainingSq);
}

/**
 * Keep a character on the position the server says it is, without the stutter
 * of assigning every packet straight to it.
 *
 * A delayed or reordered packet used to yank the character back, and an
 * extrapolated one used to send it past where it was going. This smoother
 * ignores snapshots that are older than the last one it accepted, then moves
 * the visible position toward the newest authoritative one along a straight,
 * monotonic line. It does not extrapolate, so it cannot overshoot; it never
 * reverses direction between two steps, so it cannot look like the character
 * is skating backward either.
 *
 * The correction is frame-rate independent: the same elapsed time leaves the
 * same remaining error, whether it was split into 60, 30 or 144 steps. Once
 * the remaining error reaches `snapDistance` (`0.05` by default), the position
 * is placed exactly on the target, so it converges instead of approaching
 * forever.
 * @example
 * import { network, timer } from "melonjs";
 *
 * const smoother = new network.PositionSmoother();
 *
 * // on every authoritative update
 * smoother.push({
 *     x: packet.x,
 *     y: packet.y,
 *     sequence: packet.tick,
 * });
 *
 * // once per frame, after local prediction
 * smoother.update(player.pos, timer.getDelta() / 1000);
 * @example
 * // a large correction can be slowed down so it reads as a glide, not a teleport
 * const smoother = new network.PositionSmoother({
 *     smoothing: 6,
 *     maxSpeed: 360,
 * });
 * @category Network
 */
export class PositionSmoother {
	private _smoothing: number;
	private _maxSpeed: number;
	private _snapDistance: number;
	private _target: PositionSnapshot;
	private _hasTarget: boolean;
	private _lastSequence: number | undefined;
	private _lastTime: number | undefined;
	private _distance: number;
	private _converged: boolean;

	/**
	 * @param settings - the catch-up rate, optional speed cap and snap distance
	 */
	constructor(settings: PositionSmootherSettings = {}) {
		this._smoothing =
			isFiniteNumber(settings.smoothing) && settings.smoothing >= 0
				? settings.smoothing
				: DEFAULT_SMOOTHING;
		this._maxSpeed =
			isFiniteNumber(settings.maxSpeed) && settings.maxSpeed > 0
				? settings.maxSpeed
				: Number.POSITIVE_INFINITY;
		this._snapDistance =
			isFiniteNumber(settings.snapDistance) && settings.snapDistance >= 0
				? settings.snapDistance
				: DEFAULT_SNAP_DISTANCE;
		this._target = { x: 0, y: 0 };
		this._hasTarget = false;
		this._lastSequence = undefined;
		this._lastTime = undefined;
		this._distance = 0;
		this._converged = true;
	}

	/**
	 * Whether a target has been received.
	 */
	get hasTarget(): boolean {
		return this._hasTarget;
	}

	/**
	 * The authoritative position last accepted, or `undefined` before the
	 * first update.
	 */
	get target(): Readonly<PositionSnapshot> | undefined {
		return this._hasTarget ? this._target : undefined;
	}

	/**
	 * The error left after the last {@link PositionSmoother.update | update()},
	 * in the same units as the positions.
	 */
	get distance(): number {
		return this._distance;
	}

	/**
	 * Whether the visible position is exactly on the authoritative one.
	 */
	get converged(): boolean {
		return this._converged;
	}

	/**
	 * Accept an authoritative position. A snapshot whose `sequence` is lower
	 * than, or equal to, the last accepted one is stale and is ignored; the
	 * same goes for a snapshot whose `time` is not newer. Returning `false`
	 * tells the caller that a delayed packet was dropped.
	 *
	 * A snapshot with neither field is accepted as the newest position, which
	 * is the best a protocol without ordering information can say.
	 * @param snapshot - the position and, when available, its ordering data
	 * @returns whether the snapshot was accepted
	 */
	push(snapshot: PositionSnapshot): boolean {
		if (!isFiniteNumber(snapshot.x) || !isFiniteNumber(snapshot.y)) {
			return false;
		}
		if (snapshot.z !== undefined && !isFiniteNumber(snapshot.z)) {
			return false;
		}
		if (snapshot.sequence !== undefined) {
			if (!isFiniteNumber(snapshot.sequence)) {
				return false;
			}
			if (
				this._lastSequence !== undefined &&
				snapshot.sequence <= this._lastSequence
			) {
				return false;
			}
		}
		if (snapshot.time !== undefined) {
			if (!isFiniteNumber(snapshot.time)) {
				return false;
			}
			if (this._lastTime !== undefined && snapshot.time <= this._lastTime) {
				return false;
			}
		}

		this._target.x = snapshot.x;
		this._target.y = snapshot.y;
		if (isFiniteNumber(snapshot.z)) {
			this._target.z = snapshot.z;
		} else {
			delete this._target.z;
		}
		if (snapshot.sequence !== undefined) {
			this._lastSequence = snapshot.sequence;
			this._target.sequence = snapshot.sequence;
		} else {
			delete this._target.sequence;
		}
		if (snapshot.time !== undefined) {
			this._lastTime = snapshot.time;
			this._target.time = snapshot.time;
		} else {
			delete this._target.time;
		}
		this._hasTarget = true;
		// the new target has not been reached yet; the next update measures
		// where the passed position stands against it
		this._converged = false;
		this._distance = Number.POSITIVE_INFINITY;
		return true;
	}

	/**
	 * Move the given position one frame toward the newest authoritative one.
	 *
	 * `position` is corrected in place, so this allocates nothing: pass the
	 * renderable's `pos` (or any object with `x` and `y`) and the `dt` of the
	 * frame in seconds. A frame rate-independent exponential step is used, and
	 * the position snaps exactly onto the target at `snapDistance`.
	 * @param position - the visible position to correct, in place
	 * @param dt - elapsed time in **seconds**; the engine's timer reports
	 * milliseconds, so divide by 1000
	 * @returns this, for chaining
	 */
	update(position: PositionLike, dt: number): this {
		if (!this._hasTarget) {
			return this;
		}

		const distance = smoothPosition(
			position,
			this._target,
			dt,
			this._smoothing,
			this._snapDistance,
			this._maxSpeed,
		);
		this._distance = distance;
		this._converged = distance === 0;
		return this;
	}

	/**
	 * Forget the accepted snapshots and the last sequence and time. The next
	 * {@link PositionSmoother.push | push()} starts a new stream, whatever its
	 * sequence or timestamp is. Useful after a respawn or a level change.
	 * @returns this, for chaining
	 */
	reset(): this {
		this._hasTarget = false;
		this._lastSequence = undefined;
		this._lastTime = undefined;
		this._distance = 0;
		this._converged = true;
		return this;
	}
}

/**
 * Alias of {@link PositionSmoother} that names the network role explicitly.
 * @category Network
 */
export const NetworkPositionSmoother = PositionSmoother;

/**
 * The type of the {@link NetworkPositionSmoother} alias.
 * @category Network
 */
export type NetworkPositionSmoother = PositionSmoother;
