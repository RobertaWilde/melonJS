import { beforeEach, describe, expect, it } from "vitest";
import { input } from "../src/index.js";
import {
	actionSequence,
	InputSequenceBuffer,
	sortInputSequence,
} from "../src/input/sequence.ts";

const skillEvents = [
	{ action: "fire", timestamp: 10 },
	{ action: "ice", timestamp: 20 },
	{ action: "lightning", timestamp: 30 },
];

function permutations(values) {
	if (values.length <= 1) {
		return [values];
	}
	const result = [];
	for (let index = 0; index < values.length; index++) {
		const rest = values.slice(0, index).concat(values.slice(index + 1));
		for (const permutation of permutations(rest)) {
			result.push([values[index], ...permutation]);
		}
	}
	return result;
}

describe("InputSequenceBuffer", () => {
	beforeEach(() => {
		actionSequence.clear();
	});

	it("orders events that arrive in the opposite order from their timestamps", () => {
		const sequence = new InputSequenceBuffer();
		const arrival = [skillEvents[2], skillEvents[0], skillEvents[1]];

		for (const event of arrival) {
			sequence.push(event);
		}

		expect(
			sequence.drainPresses().map((entry) => {
				return entry.action;
			}),
		).toEqual(["fire", "ice", "lightning"]);
	});

	it("places a late older event before presses that already arrived", () => {
		const sequence = new InputSequenceBuffer();
		sequence.push({ action: "first", timestamp: 0 });
		sequence.push({ action: "fourth", timestamp: 40 });
		sequence.push({ action: "third", timestamp: 30 });
		sequence.push({ action: "second", timestamp: 10 });

		expect(
			sequence.drainPresses().map((entry) => {
				return entry.action;
			}),
		).toEqual(["first", "second", "third", "fourth"]);
	});

	it("uses an explicit press order before the event timestamp", () => {
		const sequence = new InputSequenceBuffer();
		sequence.push({
			action: "late-press-number-one",
			timestamp: 999,
			order: 1,
		});
		sequence.push({ action: "early-press-number-two", timestamp: 1, order: 2 });

		expect(
			sequence.drainPresses().map((entry) => {
				return entry.action;
			}),
		).toEqual(["late-press-number-one", "early-press-number-two"]);
	});

	it("breaks equal ordering keys by deterministic receive serial", () => {
		const sequence = new InputSequenceBuffer();
		sequence.push("a", true, 65, 100);
		sequence.push("b", true, 66, 100);
		sequence.push("c", true, 67, 100);

		expect(
			sequence.drain().map((entry) => {
				return entry.action;
			}),
		).toEqual(["a", "b", "c"]);
	});

	it("processes the same input sequence twice with the same result", () => {
		const recorded = [
			{ action: "lightning", timestamp: 30, order: 3 },
			{ action: "fire", timestamp: 10, order: 1 },
			{ action: "ice", timestamp: 20, order: 2 },
		];
		const first = new InputSequenceBuffer();
		const second = new InputSequenceBuffer();

		for (const event of recorded) {
			first.push(event);
			second.push(event);
		}

		const firstResult = first.drain().map((entry) => {
			return {
				action: entry.action,
				pressed: entry.pressed,
				timestamp: entry.timestamp,
				order: entry.order,
			};
		});
		const secondResult = second.drain().map((entry) => {
			return {
				action: entry.action,
				pressed: entry.pressed,
				timestamp: entry.timestamp,
				order: entry.order,
			};
		});

		expect(secondResult).toEqual(firstResult);
		expect(
			sortInputSequence(recorded).map((event) => {
				return event.action;
			}),
		).toEqual(["fire", "ice", "lightning"]);
		expect(sortInputSequence(recorded)).toEqual(sortInputSequence(recorded));
		// The pure helper sorts a copy and leaves the recorded arrival array intact.
		expect(
			recorded.map((event) => {
				return event.action;
			}),
		).toEqual(["lightning", "fire", "ice"]);
	});

	it("lets a skill chain consume presses in press order on a replay", () => {
		const skills = {
			fire: "Fireball",
			ice: "Frost",
			lightning: "Chain Lightning",
		};
		const arrival = [
			{ action: "lightning", timestamp: 3 },
			{ action: "fire", timestamp: 1 },
			{ action: "ice", timestamp: 2 },
		];
		const cast = (events) => {
			const sequence = new InputSequenceBuffer();
			for (const event of events) {
				sequence.push(event);
			}
			return sequence.drainPresses().map((entry) => {
				return skills[entry.action];
			});
		};

		expect(cast(arrival)).toEqual(["Fireball", "Frost", "Chain Lightning"]);
		expect(cast(arrival)).toEqual(["Fireball", "Frost", "Chain Lightning"]);
	});

	it("peeks without consuming and drains the ordered table", () => {
		const sequence = new InputSequenceBuffer();
		sequence.push({ action: "b", timestamp: 2 });
		sequence.push({ action: "a", timestamp: 1 });

		expect(
			sequence.peek().map((entry) => {
				return entry.action;
			}),
		).toEqual(["a", "b"]);
		expect(sequence.length).toBe(2);
		expect(
			sequence.peek().map((entry) => {
				return entry.action;
			}),
		).toEqual(["a", "b"]);
		expect(
			sequence.drain().map((entry) => {
				return entry.action;
			}),
		).toEqual(["a", "b"]);
		expect(sequence.length).toBe(0);
		expect(sequence.drain()).toEqual([]);
	});

	it("drainPresses keeps only presses and clears releases", () => {
		const sequence = new InputSequenceBuffer();
		sequence.push({ action: "fire", pressed: true, timestamp: 1 });
		sequence.push({ action: "fire", pressed: false, timestamp: 2 });
		sequence.push({ action: "ice", pressed: true, timestamp: 3 });

		expect(
			sequence.drainPresses().map((entry) => {
				return entry.action;
			}),
		).toEqual(["fire", "ice"]);
		expect(sequence.length).toBe(0);
	});

	it("keeps two rapid presses of the same action as separate steps", () => {
		const sequence = new InputSequenceBuffer();
		sequence.push({ action: "slash", timestamp: 1 });
		sequence.push({ action: "slash", timestamp: 2 });

		const presses = sequence.drainPresses();
		expect(presses).toHaveLength(2);
		expect(presses[0].sequence).not.toBe(presses[1].sequence);
		expect(
			presses.map((entry) => {
				return entry.action;
			}),
		).toEqual(["slash", "slash"]);
	});

	it("evicts the oldest ordered entries when capacity is exceeded", () => {
		const sequence = new InputSequenceBuffer({ capacity: 3 });
		sequence.push({ action: "a", timestamp: 1 });
		sequence.push({ action: "b", timestamp: 2 });
		sequence.push({ action: "c", timestamp: 3 });
		sequence.push({ action: "d", timestamp: 4 });

		expect(
			sequence.drain().map((entry) => {
				return entry.action;
			}),
		).toEqual(["b", "c", "d"]);
	});

	it("rejects an invalid capacity", () => {
		expect(() => {
			return new InputSequenceBuffer({ capacity: 0 });
		}).toThrow("capacity must be a positive integer");
		expect(() => {
			return new InputSequenceBuffer({ capacity: 1.5 });
		}).toThrow("capacity must be a positive integer");
	});

	it("exports the class and shared sequence through the input namespace", () => {
		expect(input.InputSequenceBuffer).toBe(InputSequenceBuffer);
		expect(input.actionSequence).toBe(actionSequence);
		expect(input.inputSequence).toBe(actionSequence);

		input.actionSequence.push({ action: "namespace-action", timestamp: 1 });
		expect(
			input.actionSequence.drainPresses().map((entry) => {
				return entry.action;
			}),
		).toEqual(["namespace-action"]);
	});

	it("records bound action press and release events from the input layer", () => {
		input.bindKey(input.KEY.X, "sequence-skill-x");
		input.bindKey(input.KEY.C, "sequence-skill-c");
		actionSequence.clear();

		input.triggerKeyEvent(input.KEY.X, true);
		input.triggerKeyEvent(input.KEY.C, true);
		input.triggerKeyEvent(input.KEY.X, false);

		expect(
			actionSequence.drain().map((entry) => {
				return [entry.action, entry.pressed];
			}),
		).toEqual([
			["sequence-skill-x", true],
			["sequence-skill-c", true],
			["sequence-skill-x", false],
		]);

		input.unbindKey(input.KEY.X);
		input.unbindKey(input.KEY.C);
	});

	it("preserves press order for every arrival permutation", () => {
		const events = ["a0", "a1", "a2", "a3", "a4", "a5"].map((action, index) => {
			return {
				action,
				timestamp: index * 10,
				order: index,
			};
		});

		for (const arrival of permutations(events)) {
			const sequence = new InputSequenceBuffer();
			for (const event of arrival) {
				sequence.push(event);
			}
			expect(
				sequence.drainPresses().map((entry) => {
					return entry.action;
				}),
			).toEqual(
				events.map((event) => {
					return event.action;
				}),
			);
		}
	});
});
