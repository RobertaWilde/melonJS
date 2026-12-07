import { describe, expect, it } from "vitest";
import { event } from "../src/index.js";
import { InputBuffer, inputBuffer } from "../src/input/inputbuffer.ts";

/** a buffer whose frames tests drive by hand, never the engine loop */
const makeBuffer = (options = {}) => {
	return new InputBuffer({ autoUpdate: false, ...options });
};

describe("InputBuffer", () => {
	it("keeps the input-frame-slot-consumed table and updates it before each judgement", () => {
		const buffer = makeBuffer({ window: 4, capacity: 8 });

		buffer.push("punch"); // frame 0
		expect(buffer.entries).toEqual([
			{ input: "punch", frame: 0, slot: 0, consumed: false },
		]);

		buffer.update(); // frame 1
		buffer.push("kick");
		expect(buffer.entries).toEqual([
			{ input: "punch", frame: 0, slot: 0, consumed: false },
			{ input: "kick", frame: 1, slot: 1, consumed: false },
		]);

		// a judgement consumes the oldest match; the table keeps the row,
		// marked consumed, until the next frame update prunes it
		const taken = buffer.consume("punch");
		expect(taken).toMatchObject({
			input: "punch",
			frame: 0,
			slot: 0,
			consumed: true,
		});
		// the consumed row stays until the frame update; read the live
		// slots directly so the observation does not refresh the table
		expect(buffer.length).toBe(2);
		expect(buffer.peek("kick")).toMatchObject({ frame: 1, consumed: false });

		// the table is refreshed before the next judgement can read it
		buffer.update();
		expect(buffer.entries).toEqual([
			{ input: "kick", frame: 1, slot: 1, consumed: false },
		]);
		expect(buffer.stats.consumedThenPruned).toBe(1);
	});

	it("matches a press made a few frames before the judgement", () => {
		const buffer = makeBuffer({ window: 5 });
		buffer.push("punch");
		buffer.update({ frame: 3 });
		expect(buffer.consume("punch")).toMatchObject({ input: "punch", frame: 0 });
		buffer.update();
		expect(buffer.length).toBe(0);
	});

	it("drops inputs outside the window", () => {
		const buffer = makeBuffer({ window: 3 });
		buffer.push("punch");
		buffer.update({ frame: 3 });
		// last frame of the window: still matchable
		expect(buffer.peek("punch")).toMatchObject({ frame: 0 });
		buffer.update();
		// one frame past it: the input is gone and the miss is reported
		expect(buffer.consume("punch")).toBeNull();
		expect(buffer.stats.expired).toBe(1);
		expect(buffer.stats.missed).toBe(1);
	});

	it("treats a window of 0 as matchable only on the press frame", () => {
		const buffer = makeBuffer({ window: 0 });
		buffer.push("punch");
		expect(buffer.consume("punch")).toMatchObject({ input: "punch" });
		buffer.update();
		expect(buffer.consume("punch")).toBeNull();
		expect(buffer.length).toBe(0);
		// the press was consumed on its own frame, so its pruning counts as
		// a consumed prune, not an expiry
		expect(buffer.stats.consumedThenPruned).toBe(1);
		expect(buffer.stats.expired).toBe(0);

		// an unconsumed press on frame 0 is pruned on the frame-1 update too
		const other = makeBuffer({ window: 0 });
		other.push("kick");
		other.update();
		expect(other.entries).toEqual([]);
		expect(other.stats.expired).toBe(1);
	});

	it("keeps two consecutive presses of the same input as separate slots", () => {
		const buffer = makeBuffer({ window: 4, capacity: 4 });
		buffer.push("punch");
		buffer.update();
		buffer.push("punch");

		expect(
			buffer.entries.map((entry) => {
				return entry.frame;
			}),
		).toEqual([0, 1]);

		// each press feeds at most one combo step
		expect(buffer.consume("punch")).toMatchObject({ frame: 0 });
		expect(buffer.consume("punch")).toMatchObject({ frame: 1 });
		expect(buffer.consume("punch")).toBeNull();
		expect(buffer.stats.consumed).toBe(2);
		expect(buffer.stats.missed).toBe(1);
	});

	it("evicts the oldest slot on overflow and counts it", () => {
		const buffer = makeBuffer({ window: 10, capacity: 3 });
		buffer.push("a");
		buffer.push("b");
		buffer.push("c");
		expect(buffer.length).toBe(3);

		// the buffer is full: the new press evicts slot 0 and reuses it
		const entry = buffer.push("d");
		expect(entry.slot).toBe(0);
		expect(
			buffer.entries.map((row) => {
				return row.input;
			}),
		).toEqual(["b", "c", "d"]);
		expect(buffer.stats.overflowed).toBe(1);
		expect(buffer.stats.pressed).toBe(4);
		// the evicted input can no longer be consumed
		expect(buffer.consume("a")).toBeNull();
	});

	it("prunes expired slots before counting a push as overflow", () => {
		const buffer = makeBuffer({ window: 1, capacity: 2 });
		buffer.push("a");
		buffer.update({ frame: 2 }); // "a" is now past the window
		buffer.push("b"); // reuses the freed slot, no eviction
		expect(buffer.stats.overflowed).toBe(0);
		expect(
			buffer.entries.map((row) => {
				return row.input;
			}),
		).toEqual(["b"]);
	});

	it("handles inputs pressed on both window edges", () => {
		const buffer = makeBuffer({ window: 4 });
		buffer.push("edge"); // frame 0
		buffer.update({ frame: 4 }); // age === window: the inclusive edge
		expect(buffer.consume("edge")).toMatchObject({ frame: 0 });
		buffer.update();
		expect(buffer.length).toBe(0);

		// press exactly on the judgement frame: the zero-age edge
		const fresh = makeBuffer({ window: 4, autoUpdate: false });
		fresh.push("edge");
		expect(fresh.consume("edge")).toMatchObject({ frame: 0, consumed: true });
	});

	it("consumes the oldest buffered input when no input is named", () => {
		const buffer = makeBuffer({ window: 4 });
		buffer.push("a");
		buffer.update();
		buffer.push("b");
		expect(buffer.consume()).toMatchObject({ input: "a" });
		expect(buffer.consume()).toMatchObject({ input: "b" });
		expect(buffer.consume()).toBeNull();
	});

	it("peeks without consuming", () => {
		const buffer = makeBuffer({ window: 3 });
		buffer.push("punch");
		expect(buffer.peek("punch")).toMatchObject({ consumed: false });
		expect(buffer.peek("punch")).toMatchObject({ frame: 0 });
		expect(buffer.stats.consumed).toBe(0);
		expect(buffer.length).toBe(1);
	});

	it("rejects a backwards frame and invalid construction options", () => {
		const buffer = makeBuffer({ window: 2 });
		buffer.update({ frame: 5 });
		expect(() => {
			return buffer.update({ frame: 4 });
		}).toThrow(/backwards/);
		expect(() => {
			return makeBuffer({ window: -1 });
		}).toThrow(/non-negative/);
		expect(() => {
			return makeBuffer({ window: 1.5 });
		}).toThrow(/non-negative/);
		expect(() => {
			return makeBuffer({ capacity: 0 });
		}).toThrow(/positive/);
	});

	it("clears the table and resets the statistics independently", () => {
		const buffer = makeBuffer({ window: 3 });
		buffer.push("a");
		buffer.update({ frame: 4 });
		expect(buffer.stats.expired).toBeGreaterThan(0);

		buffer.push("b");
		buffer.clear();
		expect(buffer.entries).toEqual([]);
		expect(buffer.length).toBe(0);
		// clear leaves the counters alone
		expect(buffer.stats.pressed).toBe(2);

		buffer.resetStats();
		expect(buffer.stats).toEqual({
			pressed: 0,
			expired: 0,
			overflowed: 0,
			consumed: 0,
			missed: 0,
			consumedThenPruned: 0,
		});
	});

	it("reuses ring slots after pruning", () => {
		const buffer = makeBuffer({ window: 1, capacity: 2 });
		buffer.push("a"); // slot 0
		buffer.update();
		buffer.push("b"); // slot 1
		buffer.update(); // "a" expires
		buffer.push("c"); // wraps back to slot 0
		expect(
			buffer.entries.map((row) => {
				return row.slot;
			}),
		).toEqual([1, 0]);
		expect(
			buffer.entries.map((row) => {
				return row.input;
			}),
		).toEqual(["b", "c"]);
	});

	it("handles a capacity of 1 with a zero-length window", () => {
		const buffer = makeBuffer({ window: 0, capacity: 1 });
		buffer.push("a");
		// same-frame replacement evicts the only slot and reuses it
		const entry = buffer.push("b");
		expect(entry.slot).toBe(0);
		expect(
			buffer.entries.map((row) => {
				return row.input;
			}),
		).toEqual(["b"]);
		expect(buffer.stats.overflowed).toBe(1);
		// the next frame prunes the survivor, leaving the ring empty
		buffer.update();
		expect(buffer.length).toBe(0);
		// "a" was counted as it was evicted, "b" when its window elapsed
		expect(buffer.stats.expired).toBe(2);
	});

	it("counts consumed entries separately when they are pruned", () => {
		const buffer = makeBuffer({ window: 5 });
		buffer.push("punch");
		buffer.consume("punch");
		buffer.update();
		expect(buffer.stats.consumedThenPruned).toBe(1);
		expect(buffer.stats.expired).toBe(0);
	});

	it("runs 1000 frames of buffer management within 1 ms", () => {
		const buffer = makeBuffer({ window: 8, capacity: 16 });
		const runs = 7;
		const timings = [];
		let tableReads = 0;
		// warm up the JIT
		for (let frame = 0; frame < 200; frame++) {
			buffer.update({ frame: frame + 1 });
			if (frame % 3 === 0) {
				buffer.push(frame % 2 === 0 ? "punch" : "kick");
			}
			if (frame % 5 === 0) {
				buffer.consume("punch");
			}
		}

		for (let run = 0; run < runs; run++) {
			const start = performance.now();
			for (let frame = 0; frame < 1000; frame++) {
				buffer.update();
				if (frame % 3 === 0) {
					buffer.push(frame % 2 === 0 ? "punch" : "kick");
				}
				if (frame % 2 === 0) {
					buffer.consume("punch");
				}
				if (frame % 7 === 0) {
					tableReads += buffer.entries.length;
				}
			}
			timings.push(performance.now() - start);
		}

		timings.sort((a, b) => {
			return a - b;
		});
		const median = timings[Math.floor(runs / 2)];
		expect(median).toBeLessThan(1);
		expect(tableReads).toBeGreaterThan(0);
	});

	it("auto-updates on the engine loop and exposes the shared inputBuffer", () => {
		inputBuffer.clear();
		inputBuffer.resetStats();
		inputBuffer.push("punch");
		const frameAtStart = inputBuffer.frame;
		event.emit(event.GAME_BEFORE_UPDATE, performance.now());
		expect(inputBuffer.frame).toBe(frameAtStart + 1);
		// a default window (8 frames) keeps the press
		expect(inputBuffer.peek("punch")).toMatchObject({ input: "punch" });
		inputBuffer.clear();
	});
});
