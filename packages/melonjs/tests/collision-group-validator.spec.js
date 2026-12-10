/**
 * Regression coverage for the collision-group validation component and its
 * direct use by `Detector#shouldCollide`.
 */
import { describe, expect, it, vi } from "vitest";
import * as melon from "../src/index.js";
import Detector from "../src/physics/builtin/detector.js";
import {
	COLLISION_GROUP_BITS,
	COLLISION_GROUP_LIMITS,
	CollisionGroupCode,
	CollisionGroupPreset,
	CollisionGroupSharedTable,
	CollisionGroupValidator,
	CollisionGroupVerdict,
	collisionGroupValidator,
	collisionMasksAllow,
	collisionSharedSlotsAllow,
	createPresetCollisionGroupValidator,
} from "../src/physics/collision-group-validator.ts";

const T = COLLISION_GROUP_BITS;
const detector = new Detector({});

const randomUint32 = (seedState) => {
	let state = seedState >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state;
	};
};

const maskObject = (overrides = {}) => {
	return {
		collisionType: T.ENEMY_OBJECT,
		collisionMask: T.ALL_OBJECT,
		...overrides,
	};
};

const detectorObject = (bodyOverrides = {}, objectOverrides = {}) => {
	return {
		body: {
			collisionType: T.ENEMY_OBJECT,
			collisionMask: T.ALL_OBJECT,
			shapes: [{}],
			isStatic: false,
			...bodyOverrides,
		},
		isKinematic: false,
		...objectOverrides,
	};
};

describe("Collision group validator : four required configurations", () => {
	it("uses the corrected common groups so allies do not collide and bullets reach enemies", () => {
		const validator = createPresetCollisionGroupValidator(
			CollisionGroupPreset.COMMON,
		);
		expect(validator.validateTable().valid).toBe(true);

		const expectations = [
			["player", "player", false],
			["player", "ally", false],
			["player", "bullet", false],
			["player", "enemy", true],
			["ally", "ally", false],
			["ally", "bullet", false],
			["ally", "enemy", true],
			["enemy", "enemy", false],
			["enemy", "bullet", true],
			["bullet", "bullet", false],
			["bullet", "enemy", true],
			["enemy", "bullet", true],
		];

		for (const [groupA, groupB, expected] of expectations) {
			const decision = validator.checkPair(groupA, groupB);
			expect(decision.allowed, `${groupA} vs ${groupB}`).toBe(expected);
			expect(decision.valid).toBe(true);
		}
	});

	it("allows every group pair in the all-open configuration", () => {
		const validator = createPresetCollisionGroupValidator(
			CollisionGroupPreset.ALL_OPEN,
		);
		const keys = validator.snapshotGroups().map((group) => {
			return group.key;
		});
		expect(keys).toEqual(["player", "ally", "enemy", "bullet"]);

		for (const a of keys) {
			for (const b of keys) {
				expect(validator.canCollide(a, b), `${a} vs ${b}`).toBe(true);
			}
		}
		expect(validator.validateTable().valid).toBe(true);
	});

	it("rejects every group pair in the all-closed configuration", () => {
		const validator = createPresetCollisionGroupValidator(
			CollisionGroupPreset.ALL_CLOSED,
		);
		const keys = validator.snapshotGroups().map((group) => {
			return group.key;
		});

		for (const a of keys) {
			for (const b of keys) {
				const decision = validator.checkPair(a, b);
				expect(decision.allowed, `${a} vs ${b}`).toBe(false);
				expect(decision.code).toBe(CollisionGroupCode.CLOSED_FILTER);
			}
		}
	});

	it("reports a one-sided bullet/enemy mask as denied and observable", () => {
		const onRejection = vi.fn();
		const validator = createPresetCollisionGroupValidator(
			CollisionGroupPreset.ONE_SIDED_ALLOW,
			{ onRejection },
		);

		const decision = validator.checkPair("bullet", "enemy");
		expect(decision.allowed).toBe(false);
		expect(decision.code).toBe(CollisionGroupCode.ONE_SIDED_FILTER);
		expect(decision.direction).toEqual({ aAllowsB: true, bAllowsA: false });

		const reversed = validator.checkPair("enemy", "bullet");
		expect(reversed.allowed).toBe(false);
		expect(reversed.direction).toEqual({ aAllowsB: false, bAllowsA: true });

		const report = validator.validateTable();
		expect(report.valid).toBe(false);
		expect(report.issueCount).toBe(1);
		expect(report.issues[0].code).toBe(CollisionGroupCode.ONE_SIDED_FILTER);
		expect(onRejection).toHaveBeenCalled();
		expect(
			validator.getRejectionEvents().some((event) => {
				return event.code === "COLLISION_GROUP_ONE_SIDED_FILTER";
			}),
		).toBe(true);
	});
});

describe("Collision group validator : mask parity and boundaries", () => {
	it("keeps the exact legacy reciprocal bitwise decision", () => {
		const legacy = (typeA, maskA, typeB, maskB) => {
			return (maskA & typeB) !== 0 && (typeA & maskB) !== 0;
		};
		const boundaryValues = [
			0, 1, 3, 4, 32, 64, 0x7fffffff, 0x80000000, -2147483648, -1, 0xffffffff,
			4294967295,
		];

		for (const typeA of boundaryValues) {
			for (const maskA of boundaryValues) {
				for (const typeB of boundaryValues) {
					for (const maskB of boundaryValues) {
						const expected = legacy(typeA, maskA, typeB, maskB);
						expect(collisionMasksAllow(typeA, maskA, typeB, maskB)).toBe(
							expected,
						);
						expect(
							collisionGroupValidator.allowsMasks(typeA, maskA, typeB, maskB),
						).toBe(expected);
					}
				}
			}
		}
	});

	it("matches randomized valid 32-bit mask pairs", () => {
		const random = randomUint32(76685);
		for (let i = 0; i < 10000; i += 1) {
			const typeA = random();
			const maskA = random();
			const typeB = random();
			const maskB = random();
			const expected = (maskA & typeB) !== 0 && (typeA & maskB) !== 0;
			expect(collisionMasksAllow(typeA, maskA, typeB, maskB)).toBe(expected);
		}
	});

	it("never throws on out-of-range or non-integer masks and rejects observably", () => {
		const onRejection = vi.fn();
		const validator = new CollisionGroupValidator({ onRejection });
		const badMasks = [
			2 ** 32,
			2 ** 32 + 1,
			-2147483649,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			"4",
			true,
			false,
			null,
			undefined,
			{},
			[],
		];

		for (const badMask of badMasks) {
			const decision = validator.checkPair(
				maskObject({ collisionMask: badMask }),
				maskObject({
					collisionType: T.ENEMY_OBJECT,
					collisionMask: T.PLAYER_OBJECT,
				}),
			);
			expect(decision.allowed).toBe(false);
			expect(decision.valid).toBe(false);
			expect(decision.verdict).toBe(CollisionGroupVerdict.REJECT);
			expect(decision.code).toBe(CollisionGroupCode.INVALID_MASK);
			expect(decision.rejection?.code).toBe(CollisionGroupCode.INVALID_MASK);
		}

		expect(onRejection).toHaveBeenCalledTimes(badMasks.length);
		expect(validator.rejectionCount).toBe(badMasks.length);
		expect(validator.getRejectionEvents()).toHaveLength(badMasks.length);
	});

	it("rejects throwing getters and hostile proxies without escaping", () => {
		const validator = new CollisionGroupValidator();
		const hostile = {};
		Object.defineProperty(hostile, "collisionType", {
			enumerable: true,
			get() {
				throw new Error("getter blocked");
			},
		});

		const decision = validator.checkPair(hostile, maskObject());
		expect(decision.allowed).toBe(false);
		expect(decision.code).toBe(CollisionGroupCode.UNREADABLE_INPUT);

		const proxy = new Proxy(
			{ collisionType: T.PLAYER_OBJECT, collisionMask: T.ALL_OBJECT },
			{
				get(target, property) {
					if (property === "collisionMask") {
						throw new Error("proxy blocked");
					}
					return Reflect.get(target, property);
				},
			},
		);
		expect(() => {
			return validator.canCollide(proxy, maskObject());
		}).not.toThrow();
		expect(validator.checkPair(proxy, maskObject()).code).toBe(
			CollisionGroupCode.UNREADABLE_INPUT,
		);
	});
});

describe("Collision group validator : missing groups and observation", () => {
	it("rejects unknown keys and object references as missing groups", () => {
		const validator = new CollisionGroupValidator();
		for (const reference of [
			"ghost",
			404,
			{ id: "ghost" },
			{ name: "ghost" },
			{ key: "ghost" },
		]) {
			const decision = validator.checkPair(reference, maskObject());
			expect(decision.allowed).toBe(false);
			expect(decision.code).toBe(CollisionGroupCode.MISSING_GROUP);
		}

		expect(validator.canCollide("ghost", "player")).toBe(false);
		const removal = validator.unregisterGroup("ghost");
		expect(removal.ok).toBe(false);
		if (!removal.ok) {
			expect(removal.code).toBe(CollisionGroupCode.MISSING_GROUP);
		}
		expect(validator.getGroup("ghost")).toBeNull();
	});

	it("keeps the rejection log bounded while retaining the total count", () => {
		const validator = new CollisionGroupValidator({ maxRejectionEvents: 3 });
		for (let i = 0; i < 5; i += 1) {
			validator.checkPair(`missing-${i}`, {});
		}

		const events = validator.getRejectionEvents();
		expect(events).toHaveLength(3);
		expect(events[0].sequence).toBe(3);
		expect(events[2].sequence).toBe(5);
		expect(validator.rejectionCount).toBe(5);
	});

	it("isolates a throwing rejection observer from validation", () => {
		const observer = vi.fn(() => {
			throw new Error("observer failure");
		});
		const validator = new CollisionGroupValidator({ onRejection: observer });

		expect(() => {
			return validator.checkPair("missing", {});
		}).not.toThrow();
		expect(observer).toHaveBeenCalled();
		expect(validator.observerErrorCount).toBe(1);
		expect(validator.getRejectionEvents()).toHaveLength(1);
	});
});

describe("Collision group validator : table capacity and snapshots", () => {
	it("enforces a configurable cap and the global hard cap", () => {
		const capped = new CollisionGroupValidator({ maxGroups: 3 });
		for (let i = 0; i < 3; i += 1) {
			const result = capped.registerGroup({
				id: `group-${i}`,
				collisionType: 1 << i,
				collisionMask: T.ALL_OBJECT,
			});
			expect(result.ok).toBe(true);
		}

		const overflow = capped.registerGroup({
			id: "group-3",
			collisionType: T.USER,
			collisionMask: T.ALL_OBJECT,
		});
		expect(overflow.ok).toBe(false);
		if (!overflow.ok) {
			expect(overflow.code).toBe(CollisionGroupCode.TABLE_FULL);
		}
		expect(capped.size).toBe(3);

		const upsert = capped.registerGroup({
			id: "group-0",
			collisionType: T.PLAYER_OBJECT,
			collisionMask: T.WORLD_SHAPE,
		});
		expect(upsert.ok).toBe(true);
		expect(capped.size).toBe(3);
		expect(capped.getGroup("group-0")?.type).toBe(T.PLAYER_OBJECT);
	});

	it("clamps configured capacity to the hard maximum", () => {
		const validator = new CollisionGroupValidator({ maxGroups: 10000 });
		expect(validator.maxGroups).toBe(COLLISION_GROUP_LIMITS.maxGroups);

		for (let i = 0; i < COLLISION_GROUP_LIMITS.maxGroups; i += 1) {
			const result = validator.registerGroup({
				id: `slot-${i}`,
				collisionType: i + 1,
				collisionMask: 1,
			});
			expect(result.ok).toBe(true);
		}

		const overflow = validator.registerGroup({
			id: "beyond-hard-cap",
			collisionType: 1,
			collisionMask: 1,
		});
		expect(overflow.ok).toBe(false);
		if (!overflow.ok) {
			expect(overflow.code).toBe(CollisionGroupCode.TABLE_FULL);
		}
		expect(validator.size).toBe(COLLISION_GROUP_LIMITS.maxGroups);
	});

	it("rejects an over-cap or invalid bulk replacement without changing the old table", () => {
		const validator = new CollisionGroupValidator({ maxGroups: 2 });
		validator.replaceGroups([
			{ id: "a", collisionType: 1, collisionMask: 1 },
			{ id: "b", collisionType: 2, collisionMask: 2 },
		]);

		const full = validator.replaceGroups([
			{ id: "a", collisionType: 1, collisionMask: 1 },
			{ id: "b", collisionType: 2, collisionMask: 2 },
			{ id: "c", collisionType: 4, collisionMask: 4 },
		]);
		expect(full.ok).toBe(false);
		if (!full.ok) {
			expect(full.code).toBe(CollisionGroupCode.TABLE_FULL);
		}
		expect(
			validator.snapshotGroups().map((group) => {
				return group.key;
			}),
		).toEqual(["a", "b"]);

		const invalid = validator.replaceGroups([
			{ id: "good", collisionType: 1, collisionMask: 1 },
			{ id: "bad", collisionType: "not-a-mask", collisionMask: 1 },
		]);
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) {
			expect(invalid.code).toBe(CollisionGroupCode.INVALID_MASK);
		}
		expect(validator.getGroup("good")).toBeNull();
		expect(validator.getGroup("a")?.type).toBe(1);
	});

	it("returns immutable snapshots and supports aliases", () => {
		const validator = createPresetCollisionGroupValidator(
			CollisionGroupPreset.COMMON,
		);
		const snapshot = validator.snapshotGroups();
		expect(snapshot).toHaveLength(4);
		expect(() => {
			snapshot[0].key = "changed";
		}).toThrow(TypeError);

		expect(validator.getGroup("Player")?.key).toBe("player");
		validator.registerGroup({
			id: "player",
			name: "Player One",
			collisionType: T.PLAYER_OBJECT,
			collisionMask: T.ENEMY_OBJECT,
		});
		expect(validator.getGroup("Player One")?.key).toBe("player");
		expect(validator.getGroup("Player")).toBeNull();
		expect(validator.size).toBe(4);
	});
});

describe("Collision group validator : shared fixed-capacity table", () => {
	it("stores consistent records and enforces slots and masks", () => {
		const table = new CollisionGroupSharedTable({ capacity: 4 });
		expect(table.capacity).toBe(4);
		expect(table.buffer.byteLength).toBe((1 + 4 * 5) * 4);

		const write = table.setRecord(0, {
			type: T.PLAYER_OBJECT,
			mask: T.ALL_OBJECT,
			key: 10,
		});
		expect(write.ok).toBe(true);
		const record = table.readRecord(0);
		expect(record).toMatchObject({
			slot: 0,
			type: 1,
			mask: 0xffffffff,
			key: 10,
			active: true,
		});
		expect(record?.sequence).toBe(2);

		table.setRecord(1, {
			type: T.ENEMY_OBJECT,
			mask: T.PLAYER_OBJECT,
			key: 11,
		});
		expect(collisionSharedSlotsAllow(table, 0, 1)).toBe(true);
		expect(collisionSharedSlotsAllow(table, 1, 0)).toBe(true);
		expect(collisionSharedSlotsAllow(table, 0, 2)).toBe(false);

		expect(table.setRecord(4, { type: 1, mask: 1 }).ok).toBe(false);
		expect(table.setRecord(1, { type: 1.5, mask: 1 }).ok).toBe(false);
		expect(table.readRecord(99)).toBeNull();

		const bounded = new CollisionGroupSharedTable({ capacity: 1000 });
		expect(bounded.capacity).toBe(COLLISION_GROUP_LIMITS.maxGroups);

		if (typeof SharedArrayBuffer !== "undefined") {
			const shared = new CollisionGroupSharedTable();
			expect(shared.isShared).toBe(true);
		}
	});
});

describe("Detector#shouldCollide direct integration", () => {
	it("applies the component predicate to the friendly/enemy/bullet scenario", () => {
		const player = detectorObject({
			collisionType: T.PLAYER_OBJECT,
			collisionMask: T.WORLD_SHAPE | T.ENEMY_OBJECT,
		});
		const ally = detectorObject({
			collisionType: T.NPC_OBJECT,
			collisionMask: T.WORLD_SHAPE | T.ENEMY_OBJECT,
		});
		const friendlyBullet = detectorObject({
			collisionType: T.PROJECTILE_OBJECT,
			collisionMask: T.WORLD_SHAPE | T.ENEMY_OBJECT,
		});
		const enemy = detectorObject({
			collisionType: T.ENEMY_OBJECT,
			collisionMask:
				T.WORLD_SHAPE | T.PLAYER_OBJECT | T.NPC_OBJECT | T.PROJECTILE_OBJECT,
		});
		const brokenBullet = detectorObject({
			collisionType: T.PROJECTILE_OBJECT,
			collisionMask: T.ENEMY_OBJECT,
		});
		const brokenEnemy = detectorObject({
			collisionType: T.ENEMY_OBJECT,
			collisionMask: T.NO_OBJECT,
		});

		expect(detector.shouldCollide(player, ally)).toBe(false);
		expect(detector.shouldCollide(ally, player)).toBe(false);
		expect(detector.shouldCollide(friendlyBullet, enemy)).toBe(true);
		expect(detector.shouldCollide(enemy, friendlyBullet)).toBe(true);
		expect(detector.shouldCollide(brokenBullet, brokenEnemy)).toBe(false);
	});

	it("agrees with the extracted predicate for randomized detector bodies", () => {
		const random = randomUint32(76686);
		for (let i = 0; i < 3000; i += 1) {
			const typeA = random();
			const maskA = random();
			const typeB = random();
			const maskB = random();
			const a = detectorObject({ collisionType: typeA, collisionMask: maskA });
			const b = detectorObject({ collisionType: typeB, collisionMask: maskB });
			const expected = collisionMasksAllow(typeA, maskA, typeB, maskB);
			expect(detector.shouldCollide(a, b)).toBe(expected);
		}
	});

	it("keeps the detector's structural guards ahead of the group predicate", () => {
		const noBody = { body: undefined, isKinematic: false };
		const noShapes = detectorObject(
			{},
			{ body: { collisionType: 1, collisionMask: 1, shapes: [] } },
		);
		const kinematic = detectorObject({}, { isKinematic: true });
		const bothStatic = detectorObject(
			{ isStatic: true },
			{ body: { ...detectorObject().body, isStatic: true } },
		);
		const valid = detectorObject();

		expect(detector.shouldCollide(noBody, valid)).toBe(false);
		expect(detector.shouldCollide(noShapes, valid)).toBe(false);
		expect(detector.shouldCollide(kinematic, valid)).toBe(false);
		expect(
			detector.shouldCollide(bothStatic, detectorObject({ isStatic: true })),
		).toBe(false);
		expect(detector.shouldCollide(valid, valid)).toBe(false);
	});
});

describe("public engine export", () => {
	it("exports the validator and hot predicate from melonjs", () => {
		expect(melon.CollisionGroupValidator).toBe(CollisionGroupValidator);
		expect(melon.CollisionGroupSharedTable).toBe(CollisionGroupSharedTable);
		expect(melon.collisionGroupValidator).toBe(collisionGroupValidator);
		expect(melon.collisionMasksAllow).toBe(collisionMasksAllow);
		expect(melon.CollisionGroupPreset.COMMON).toBe("common");
		expect(melon.COLLISION_GROUP_LIMITS.maxGroups).toBe(32);
	});
});
