import { describe, expect, it } from "vitest";
import {
	math,
	network,
	PositionSmoother,
	Vector2d,
	Vector3d,
} from "../src/index.js";

const FRAME = 1 / 60;

/** distance between a position and a target, in 2D or 3D */
const distance = (position, target) => {
	const dx = target.x - position.x;
	const dy = target.y - position.y;
	const dz = (target.z ?? 0) - (position.z ?? 0);
	return Math.sqrt(dx * dx + dy * dy + dz * dz);
};

/** a deterministic pseudo-random number in [0, 1), for reproducible jitter */
const random = (() => {
	let state = 0x9e3779b9;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
})();

describe("network.PositionSmoother", () => {
	it("approaches without overshooting or reversing, then settles exactly", () => {
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		const target = { x: 100, y: 40 };
		expect(smoother.push(target)).toBe(true);

		let previous = distance(position, target);
		let steps = 0;
		while (!smoother.converged && steps < 300) {
			smoother.update(position, FRAME);
			const remaining = distance(position, target);
			// each step reduces the error and stays on the segment to the target
			expect(remaining).toBeLessThanOrEqual(previous + 1e-9);
			expect(position.x).toBeGreaterThanOrEqual(0);
			expect(position.x).toBeLessThanOrEqual(100);
			expect(position.y).toBeGreaterThanOrEqual(0);
			expect(position.y).toBeLessThanOrEqual(40);
			previous = remaining;
			steps++;
		}

		expect(steps).toBeLessThan(300);
		expect(smoother.converged).toBe(true);
		expect(smoother.distance).toBe(0);
		expect(position.x).toBe(target.x);
		expect(position.y).toBe(target.y);
		expect(distance(position, target)).toBeLessThanOrEqual(0.05);
	});

	it("takes the same time at 30, 60 and 144 Hz", () => {
		const target = { x: 100, y: 40 };
		const run = (hz, seconds) => {
			const smoother = new PositionSmoother();
			const position = new Vector2d(0, 0);
			smoother.push(target);
			for (let step = 0; step < hz * seconds; step++) {
				smoother.update(position, 1 / hz);
			}
			return { x: position.x, y: position.y };
		};

		const at30 = run(30, 0.5);
		const at60 = run(60, 0.5);
		const at144 = run(144, 0.5);
		expect(at60.x).toBeCloseTo(at30.x, 9);
		expect(at60.x).toBeCloseTo(at144.x, 9);
		expect(at60.y).toBeCloseTo(at30.y, 9);
		expect(at60.y).toBeCloseTo(at144.y, 9);
	});

	it("ignores reordered and duplicate sequences instead of pulling back", () => {
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		expect(smoother.push({ x: 20, y: 0, sequence: 10 })).toBe(true);
		expect(smoother.target.sequence).toBe(10);

		// a delayed packet from before the newest one, then a duplicate
		expect(smoother.push({ x: 0, y: 0, sequence: 9 })).toBe(false);
		expect(smoother.push({ x: 20, y: 0, sequence: 10 })).toBe(false);
		expect(smoother.target.x).toBe(20);

		smoother.update(position, FRAME);
		expect(position.x).toBeGreaterThan(0);

		// a genuinely newer packet is accepted
		expect(smoother.push({ x: 21, y: 0, sequence: 11 })).toBe(true);
		expect(smoother.target.x).toBe(21);
	});

	it("uses server time when the protocol has timestamps instead", () => {
		const smoother = new PositionSmoother();
		expect(smoother.push({ x: 30, y: 5, time: 2_000 })).toBe(true);
		expect(smoother.push({ x: 10, y: 5, time: 1_990 })).toBe(false);
		expect(smoother.push({ x: 30, y: 5, time: 2_000 })).toBe(false);
		expect(smoother.push({ x: 31, y: 5, time: 2_010 })).toBe(true);
		expect(smoother.target.x).toBe(31);
	});

	it("keeps every visible step small under bursty, out-of-order snapshots", () => {
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		let sequence = 0;
		let maximumStep = 0;

		// ten seconds of 5-unit jitter, with old packets arriving late
		const late = [];
		for (let frame = 0; frame < 600; frame++) {
			if (frame % 8 === 0) {
				sequence++;
				const snapshot = {
					x: (random() * 2 - 1) * 5,
					y: (random() * 2 - 1) * 5,
					sequence,
				};
				expect(smoother.push(snapshot)).toBe(true);
				// every third snapshot is replayed two packets later
				if (sequence % 3 === 0) {
					late.push(snapshot);
				}
			}
			if (frame % 8 === 4 && late.length > 0) {
				// stale: it must be dropped rather than move the target back
				expect(smoother.push(late.shift())).toBe(false);
			}

			const beforeX = position.x;
			const beforeY = position.y;
			smoother.update(position, FRAME);
			maximumStep = Math.max(
				maximumStep,
				Math.hypot(position.x - beforeX, position.y - beforeY),
			);
		}

		// the jitter spans 10 units on each axis, so the largest possible
		// correction is about 14 units; a fixed-alpha 60 Hz step covers 12.5%
		// of it, and no frame may jump more than 2 units
		expect(maximumStep).toBeLessThanOrEqual(2);
		expect(Number.isFinite(position.x)).toBe(true);
		expect(Number.isFinite(position.y)).toBe(true);
	});

	it("converges to the newest authority once the jitter stops", () => {
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		const authority = { x: 75, y: 25 };

		// a delayed burst leaves the visible position well away from authority
		smoother.push({ x: -40, y: 70, sequence: 1 });
		for (let frame = 0; frame < 60; frame++) {
			smoother.update(position, FRAME);
		}
		expect(distance(position, authority)).toBeGreaterThan(50);

		smoother.push({ ...authority, sequence: 2 });
		for (let frame = 0; frame < 200; frame++) {
			smoother.update(position, FRAME);
		}

		expect(smoother.converged).toBe(true);
		expect(distance(position, authority)).toBeLessThanOrEqual(0.05);
		expect(position.x).toBe(authority.x);
		expect(position.y).toBe(authority.y);
	});

	it("stays bounded and reconverges after ten minutes of continuous jitter", () => {
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		const seconds = 10 * 60;
		const frames = seconds * 60;
		const initial = { x: 120, y: 105, sequence: 1 };
		expect(smoother.push(initial)).toBe(true);
		position.x = initial.x;
		position.y = initial.y;
		let sequence = 1;
		let maximumError = 0;
		let latestAuthority = { x: 0, y: 0 };

		for (let frame = 0; frame < frames; frame++) {
			const now = frame / 60;
			if (frame % 10 === 0) {
				// a character circling inside a bounded area, plus packet jitter
				latestAuthority = {
					x: 120 + 40 * Math.sin(now * 0.7) + (random() * 2 - 1) * 4,
					y: 80 + 25 * Math.cos(now * 0.5) + (random() * 2 - 1) * 4,
					sequence: ++sequence,
				};
				expect(smoother.push(latestAuthority)).toBe(true);
			}

			smoother.update(position, FRAME);
			maximumError = Math.max(
				maximumError,
				distance(position, latestAuthority),
			);

			// no coordinate may wander: every step is derived from the newest
			// absolute authority, never from an accumulated delta
			expect(position.x).toBeGreaterThanOrEqual(0);
			expect(position.x).toBeLessThanOrEqual(300);
			expect(position.y).toBeGreaterThanOrEqual(0);
			expect(position.y).toBeLessThanOrEqual(200);
		}

		// the moving authority plus smoothing lag and jitter stays bounded
		expect(maximumError).toBeLessThan(50);

		const finalAuthority = { x: 180, y: 100, sequence: sequence + 1 };
		expect(smoother.push(finalAuthority)).toBe(true);
		for (let frame = 0; frame < 200; frame++) {
			smoother.update(position, FRAME);
		}
		expect(smoother.converged).toBe(true);
		expect(distance(position, finalAuthority)).toBeLessThanOrEqual(0.05);
	});

	it("caps a large correction at maxSpeed without overshooting", () => {
		const smoother = new PositionSmoother({ maxSpeed: 300 });
		const position = new Vector2d(0, 0);
		smoother.push({ x: 1_000, y: 0 });

		smoother.update(position, FRAME);
		expect(position.x).toBeLessThanOrEqual(300 * FRAME + 1e-9);
		expect(position.x).toBeGreaterThanOrEqual(0);

		for (let frame = 0; frame < 300; frame++) {
			smoother.update(position, FRAME);
			expect(position.x).toBeGreaterThanOrEqual(0);
			expect(position.x).toBeLessThanOrEqual(1_000);
		}
		expect(smoother.converged).toBe(true);
		expect(position.x).toBe(1_000);
	});

	it("smooths a 3D position, and leaves a 2D one 2D", () => {
		const smoother = new PositionSmoother();
		const position = new Vector3d(0, 0, 0);
		smoother.push({ x: 12, y: 8, z: 6 });
		for (let frame = 0; frame < 300; frame++) {
			smoother.update(position, FRAME);
		}
		expect(position.x).toBe(12);
		expect(position.y).toBe(8);
		expect(position.z).toBe(6);

		const flat = new Vector2d(0, 0);
		const flatSmoother = new PositionSmoother();
		flatSmoother.push({ x: 10, y: 10, z: 50 });
		for (let frame = 0; frame < 300; frame++) {
			flatSmoother.update(flat, FRAME);
		}
		expect(flat.x).toBe(10);
		expect(flat.y).toBe(10);
		expect(flat.z).toBeUndefined();
	});

	it("recovers from a poisoned local position and ignores bad packets", () => {
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		expect(smoother.push({ x: Number.NaN, y: 0 })).toBe(false);
		expect(smoother.push({ x: 0, y: Number.POSITIVE_INFINITY })).toBe(false);
		expect(smoother.hasTarget).toBe(false);

		smoother.push({ x: 40, y: 20 });
		position.x = Number.NaN;
		smoother.update(position, FRAME);
		expect(Number.isFinite(position.x)).toBe(true);
		expect(Number.isFinite(position.y)).toBe(true);

		// a bad delta must not move the character or produce NaNs
		const before = { x: position.x, y: position.y };
		smoother.update(position, Number.NaN);
		expect(position.x).toBe(before.x);
		expect(position.y).toBe(before.y);
		smoother.update(position, -1);
		expect(position.x).toBe(before.x);
		expect(position.y).toBe(before.y);
	});

	it("reset starts a new packet stream", () => {
		const smoother = new PositionSmoother();
		expect(smoother.push({ x: 10, y: 10, sequence: 100 })).toBe(true);
		expect(smoother.push({ x: 11, y: 10, sequence: 99 })).toBe(false);
		smoother.reset();
		expect(smoother.hasTarget).toBe(false);
		expect(smoother.target).toBeUndefined();
		expect(smoother.push({ x: 0, y: 0, sequence: 1 })).toBe(true);
		expect(smoother.target.x).toBe(0);
	});

	it("runs within 1.1x the per-frame cost of per-axis damp", () => {
		const ITERATIONS = 100_000;
		const target = { x: 100, y: 60 };
		const smoother = new PositionSmoother();
		const position = new Vector2d(0, 0);
		const baselinePosition = new Vector2d(0, 0);

		const baseline = () => {
			for (let index = 0; index < ITERATIONS; index++) {
				baselinePosition.x = math.damp(baselinePosition.x, target.x, 8, FRAME);
				baselinePosition.y = math.damp(baselinePosition.y, target.y, 8, FRAME);
			}
			return baselinePosition.x + baselinePosition.y;
		};

		const corrected = () => {
			position.x = 0;
			position.y = 0;
			smoother.reset();
			smoother.push(target);
			for (let index = 0; index < ITERATIONS; index++) {
				smoother.update(position, FRAME);
			}
			return position.x + position.y;
		};

		// let the JIT compile both paths before anything is timed
		for (let run = 0; run < 3; run++) {
			baseline();
			corrected();
		}

		const times = { baseline: [], corrected: [] };
		let sink = 0;
		const time = (fn) => {
			const start = performance.now();
			sink += fn();
			return performance.now() - start;
		};
		for (let run = 0; run < 7; run++) {
			// alternate the order, so a warm-up or load spike does not favour one
			if (run % 2 === 0) {
				times.baseline.push(time(baseline));
				times.corrected.push(time(corrected));
			} else {
				times.corrected.push(time(corrected));
				times.baseline.push(time(baseline));
			}
		}
		const median = (values) => {
			values.sort((a, b) => {
				return a - b;
			});
			return values[Math.floor(values.length / 2)];
		};

		const ratio = median(times.corrected) / median(times.baseline);
		expect(Number.isFinite(sink)).toBe(true);
		expect(ratio).toBeLessThanOrEqual(1.1);
	});
});

describe("network namespace", () => {
	it("exports the smoother and its network-named alias", () => {
		expect(network.PositionSmoother).toBe(PositionSmoother);
		expect(network.NetworkPositionSmoother).toBe(PositionSmoother);
		expect(new network.PositionSmoother()).toBeInstanceOf(PositionSmoother);
	});
});
