/**
 * Bounded collision-group validation for the physics layer.
 *
 * melonJS filters a pair with the two reciprocal bit tests
 * `(maskA & typeB) !== 0 && (maskB & typeA) !== 0`. This module keeps that
 * exact hot predicate in {@link collisionMasksAllow}, while the validator
 * adds configuration storage, input validation, observable rejections and a
 * fixed-capacity table. The built-in detector calls the hot predicate
 * directly, so normal pair filtering has no validation or allocation on the
 * per-pair path.
 *
 * The high-level validator is synchronous and publishes immutable group
 * records. A bulk replacement builds the next table before swapping it, so
 * a reader never sees a partially updated configuration. The optional
 * {@link CollisionGroupSharedTable} provides the same fixed record layout
 * over `SharedArrayBuffer` for worker-thread updates.
 * @module physics/collision-group-validator
 */

const UINT32_MAX = 0xffffffff;
const INT32_MIN = -0x80000000;
const DEFAULT_MAX_REJECTION_EVENTS = 128;

/** Hard resource limits enforced by every table and observation buffer. */
export const COLLISION_GROUP_LIMITS = Object.freeze({
	maxGroups: 32,
	maxNameLength: 64,
	maxRejectionEvents: 256,
	defaultMaxRejectionEvents: DEFAULT_MAX_REJECTION_EVENTS,
	maskBits: 32,
} as const);

/** Stable machine-readable outcomes for validation and rejected input. */
export const CollisionGroupCode = Object.freeze({
	OK: "COLLISION_GROUP_OK",
	INVALID_MASK: "COLLISION_GROUP_INVALID_MASK",
	INVALID_GROUP: "COLLISION_GROUP_INVALID_GROUP",
	MISSING_GROUP: "COLLISION_GROUP_MISSING_GROUP",
	TABLE_FULL: "COLLISION_GROUP_TABLE_FULL",
	ONE_SIDED_FILTER: "COLLISION_GROUP_ONE_SIDED_FILTER",
	CLOSED_FILTER: "COLLISION_GROUP_CLOSED_FILTER",
	UNREADABLE_INPUT: "COLLISION_GROUP_UNREADABLE_INPUT",
	TABLE_SLOT_INVALID: "COLLISION_GROUP_TABLE_SLOT_INVALID",
	TABLE_RECORD_INVALID: "COLLISION_GROUP_TABLE_RECORD_INVALID",
} as const);

/** Whether a pair is allowed, deliberately denied, or rejected as invalid. */
export const CollisionGroupVerdict = Object.freeze({
	ALLOW: "allow",
	DENY: "deny",
	REJECT: "reject",
} as const);

/**
 * Filter direction used by {@link CollisionGroupValidator#checkPair}.
 *
 * `bidirectional` matches the physics engine and requires both mask tests.
 * `either` is only for configuration analysis of a deliberately directional
 * rule; the physical detector always uses the bidirectional predicate.
 */
export const CollisionGroupMode = Object.freeze({
	BIDIRECTIONAL: "bidirectional",
	EITHER: "either",
} as const);

/** Ready-made configurations used by the requirement's four scenarios. */
export const CollisionGroupPreset = Object.freeze({
	COMMON: "common",
	ALL_OPEN: "all-open",
	ALL_CLOSED: "all-closed",
	ONE_SIDED_ALLOW: "one-sided-allow",
} as const);

/** The engine's built-in 32-bit collision category bits. */
export const COLLISION_GROUP_BITS = Object.freeze({
	NO_OBJECT: 0,
	PLAYER_OBJECT: 1 << 0,
	NPC_OBJECT: 1 << 1,
	ENEMY_OBJECT: 1 << 2,
	COLLECTABLE_OBJECT: 1 << 3,
	ACTION_OBJECT: 1 << 4,
	PROJECTILE_OBJECT: 1 << 5,
	WORLD_SHAPE: 1 << 6,
	USER: 1 << 7,
	ALL_OBJECT: 0xffffffff,
} as const);

export type CollisionGroupCodeValue =
	(typeof CollisionGroupCode)[keyof typeof CollisionGroupCode];
export type CollisionGroupVerdictValue =
	(typeof CollisionGroupVerdict)[keyof typeof CollisionGroupVerdict];
export type CollisionGroupModeValue =
	(typeof CollisionGroupMode)[keyof typeof CollisionGroupMode];
export type CollisionGroupPresetValue =
	(typeof CollisionGroupPreset)[keyof typeof CollisionGroupPreset];

/** A declared group. Unknown fields are ignored; mask fields accept aliases. */
export interface CollisionGroupDefinition {
	id?: string | number;
	name?: string | number;
	key?: string | number;
	group?: string | number;
	collisionType?: unknown;
	collisionMask?: unknown;
	type?: unknown;
	mask?: unknown;
	category?: unknown;
	filterMask?: unknown;
}

/** An immutable, normalized table record. */
export interface CollisionGroupRecord {
	readonly key: string;
	readonly name: string;
	/** Unsigned 32-bit representation; bitwise operations still use Int32. */
	readonly type: number;
	readonly mask: number;
}

/** One bounded observable rejection event. */
export interface CollisionGroupRejectionEvent {
	readonly sequence: number;
	readonly code: CollisionGroupCodeValue;
	readonly message: string;
	readonly details: Readonly<Record<string, unknown>>;
}

/** The two directional mask results behind a pair decision. */
export interface CollisionGroupPairDirection {
	readonly aAllowsB: boolean;
	readonly bAllowsA: boolean;
}

/** Normalized mask values returned for a validated pair. */
export interface CollisionGroupMaskSnapshot {
	readonly typeA: number;
	readonly maskA: number;
	readonly typeB: number;
	readonly maskB: number;
}

/** Structured result of a safe pair evaluation. */
export interface CollisionGroupPairDecision {
	readonly allowed: boolean;
	readonly valid: boolean;
	readonly verdict: CollisionGroupVerdictValue;
	readonly code: CollisionGroupCodeValue;
	readonly reason: string;
	readonly mode: CollisionGroupModeValue;
	readonly direction: CollisionGroupPairDirection;
	readonly masks?: CollisionGroupMaskSnapshot;
	readonly version: number;
	readonly rejection?: CollisionGroupRejectionEvent;
}

export interface CollisionGroupPairOptions {
	mode?: CollisionGroupModeValue;
}

export interface CollisionGroupValidatorOptions {
	maxGroups?: number;
	maxRejectionEvents?: number;
	onRejection?: (event: CollisionGroupRejectionEvent) => void;
}

export type CollisionGroupRegistrationResult =
	| {
			readonly ok: true;
			readonly group: CollisionGroupRecord;
			readonly version: number;
	  }
	| {
			readonly ok: false;
			readonly accepted: false;
			readonly code: CollisionGroupCodeValue;
			readonly message: string;
			readonly rejection: CollisionGroupRejectionEvent;
	  };

export type CollisionGroupTableReplaceResult =
	| {
			readonly ok: true;
			readonly groups: readonly CollisionGroupRecord[];
			readonly version: number;
	  }
	| {
			readonly ok: false;
			readonly code: CollisionGroupCodeValue;
			readonly message: string;
			readonly rejection: CollisionGroupRejectionEvent;
	  };

export interface CollisionGroupTableValidationReport {
	readonly ok: true;
	readonly valid: boolean;
	readonly checkedPairs: number;
	readonly issueCount: number;
	readonly issues: readonly CollisionGroupRejectionEvent[];
}

export interface CollisionGroupSharedTableOptions {
	capacity?: number;
	shared?: boolean;
	buffer?: ArrayBuffer | SharedArrayBuffer;
}

export interface CollisionGroupSharedRecord {
	readonly slot: number;
	readonly sequence: number;
	readonly type: number;
	readonly mask: number;
	readonly key: number;
	readonly active: boolean;
}

export type CollisionGroupSharedWriteResult =
	| { readonly ok: true; readonly slot: number }
	| {
			readonly ok: false;
			readonly code: CollisionGroupCodeValue;
			readonly message: string;
	  };

interface NormalizedGroup {
	readonly record: CollisionGroupRecord;
}

interface GroupDefinitionError {
	readonly code: CollisionGroupCodeValue;
	readonly message: string;
	readonly details: Record<string, unknown>;
}

type NormalizeGroupResult = NormalizedGroup | GroupDefinitionError;

type ResolvedReference =
	| { readonly kind: "mask"; readonly type: unknown; readonly mask: unknown }
	| {
			readonly kind: "group";
			readonly key: string;
			readonly group: CollisionGroupRecord;
	  }
	| {
			readonly kind: "invalid";
			readonly code: CollisionGroupCodeValue;
			readonly message: string;
			readonly details?: Record<string, unknown>;
	  };

/**
 * A collision mask is a 32-bit bitfield. The engine's bitwise operators also
 * accept the signed Int32 form produced by `USER << 24`; both forms normalize
 * to the same unsigned bits with `>>> 0`.
 * @param value - The raw mask or category value.
 * @returns `true` when the value is an integer representable in 32 bits.
 */
export function isValidCollisionMask(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= INT32_MIN &&
		value <= UINT32_MAX
	);
}

/**
 * Normalize a valid mask to its unsigned 32-bit representation. Invalid values
 * normalize to `0`, which is the safe deny-all bitfield.
 * @param value - The raw mask or category value.
 * @returns The unsigned 32-bit mask.
 */
export function normalizeCollisionMask(value: unknown): number {
	return isValidCollisionMask(value) ? value >>> 0 : 0;
}

/**
 * One directional half of the engine filter.
 * @param category - The other body's `collisionType`.
 * @param mask - This body's `collisionMask`.
 * @returns `true` when this mask contains the other category.
 */
export function directionalMaskAllows(
	category: unknown,
	mask: unknown,
): boolean {
	return ((mask as number) & (category as number)) !== 0;
}

/**
 * The exact built-in physics pair filter, extracted so the detector and the
 * validator share one implementation. This is the hot path: it performs only
 * the same two bitwise tests as the original inline expression and allocates
 * nothing.
 * @param typeA - Body A's collision type/category bits.
 * @param maskA - Body A's collision mask.
 * @param typeB - Body B's collision type/category bits.
 * @param maskB - Body B's collision mask.
 * @returns `true` when both directions admit the pair.
 */
export function collisionMasksAllow(
	typeA: unknown,
	maskA: unknown,
	typeB: unknown,
	maskB: unknown,
): boolean {
	return (
		((maskA as number) & (typeB as number)) !== 0 &&
		((typeA as number) & (maskB as number)) !== 0
	);
}

function boundedInteger(
	value: unknown,
	fallback: number,
	minimum: number,
	maximum: number,
): number {
	if (typeof value !== "number" || !Number.isInteger(value)) {
		return fallback;
	}
	if (value < minimum) {
		return minimum;
	}
	if (value > maximum) {
		return maximum;
	}
	return value;
}

function errorMessage(error: unknown): string {
	try {
		if (error instanceof Error && typeof error.message === "string") {
			return error.message.slice(0, 200);
		}
		return String(error).slice(0, 200);
	} catch {
		return "Unprintable validation error";
	}
}

function stringifyUnknown(value: unknown): string {
	if (typeof value === "string") {
		return value.slice(0, 80);
	}
	if (
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "bigint" ||
		value === null ||
		value === undefined
	) {
		return String(value);
	}
	try {
		return Object.prototype.toString.call(value).slice(0, 80);
	} catch {
		return "[unprintable value]";
	}
}

function readGroupIdentity(
	input: Record<string, unknown>,
): { key: string; name: string } | GroupDefinitionError {
	const rawKey = input.id ?? input.name ?? input.key ?? input.group;
	if (rawKey === undefined || rawKey === null) {
		return {
			code: CollisionGroupCode.INVALID_GROUP,
			message: "Collision group requires an id, name, key or group identifier.",
			details: {},
		};
	}

	let key: string;
	if (typeof rawKey === "string") {
		key = rawKey;
	} else if (typeof rawKey === "number" && Number.isInteger(rawKey)) {
		key = String(rawKey);
	} else {
		return {
			code: CollisionGroupCode.INVALID_GROUP,
			message: "Collision group identifier must be a string or integer.",
			details: { value: stringifyUnknown(rawKey) },
		};
	}

	if (key.length === 0 || key.length > COLLISION_GROUP_LIMITS.maxNameLength) {
		return {
			code: CollisionGroupCode.INVALID_GROUP,
			message: `Collision group identifier must be 1 to ${COLLISION_GROUP_LIMITS.maxNameLength} characters.`,
			details: { length: key.length },
		};
	}

	const rawName = input.name ?? rawKey;
	const name =
		typeof rawName === "string" ? rawName : stringifyUnknown(rawName);
	if (name.length > COLLISION_GROUP_LIMITS.maxNameLength) {
		return {
			code: CollisionGroupCode.INVALID_GROUP,
			message: `Collision group name must be at most ${COLLISION_GROUP_LIMITS.maxNameLength} characters.`,
			details: { length: name.length },
		};
	}

	return { key, name: name.length > 0 ? name : key };
}

function readDefinitionMasks(input: Record<string, unknown>): {
	type: unknown;
	mask: unknown;
} {
	return {
		type: input.collisionType ?? input.type ?? input.category,
		mask: input.collisionMask ?? input.mask ?? input.filterMask,
	};
}

/**
 * Validate and normalize one group definition without mutating a table.
 * @param definition - The raw group definition supplied by game code or configuration.
 * @returns A frozen normalized record, or a stable validation error.
 */
export function normalizeCollisionGroupDefinition(
	definition: unknown,
): NormalizeGroupResult {
	if (
		typeof definition !== "object" ||
		definition === null ||
		Array.isArray(definition)
	) {
		return {
			code: CollisionGroupCode.INVALID_GROUP,
			message: "Collision group definition must be an object.",
			details: {
				kind: Array.isArray(definition) ? "array" : typeof definition,
			},
		};
	}

	const input = definition as Record<string, unknown>;
	const identity = readGroupIdentity(input);
	if ("code" in identity) {
		return identity;
	}

	const masks = readDefinitionMasks(input);
	const invalidFields: string[] = [];
	if (!isValidCollisionMask(masks.type)) {
		invalidFields.push("collisionType");
	}
	if (!isValidCollisionMask(masks.mask)) {
		invalidFields.push("collisionMask");
	}
	if (invalidFields.length > 0) {
		return {
			code: CollisionGroupCode.INVALID_MASK,
			message: `Collision group has out-of-range or non-integer mask fields: ${invalidFields.join(", ")}.`,
			details: {
				invalidFields,
				collisionType: String(masks.type).slice(0, 80),
				collisionMask: String(masks.mask).slice(0, 80),
			},
		};
	}

	return {
		record: Object.freeze({
			key: identity.key,
			name: identity.name,
			type: normalizeCollisionMask(masks.type),
			mask: normalizeCollisionMask(masks.mask),
		}),
	};
}

const PRESET_GROUPS: Record<
	CollisionGroupPresetValue,
	readonly CollisionGroupDefinition[]
> = {
	[CollisionGroupPreset.COMMON]: [
		{
			id: "player",
			name: "Player",
			collisionType: COLLISION_GROUP_BITS.PLAYER_OBJECT,
			collisionMask:
				COLLISION_GROUP_BITS.WORLD_SHAPE | COLLISION_GROUP_BITS.ENEMY_OBJECT,
		},
		{
			id: "ally",
			name: "Ally",
			collisionType: COLLISION_GROUP_BITS.NPC_OBJECT,
			collisionMask:
				COLLISION_GROUP_BITS.WORLD_SHAPE | COLLISION_GROUP_BITS.ENEMY_OBJECT,
		},
		{
			id: "enemy",
			name: "Enemy",
			collisionType: COLLISION_GROUP_BITS.ENEMY_OBJECT,
			collisionMask:
				COLLISION_GROUP_BITS.WORLD_SHAPE |
				COLLISION_GROUP_BITS.PLAYER_OBJECT |
				COLLISION_GROUP_BITS.NPC_OBJECT |
				COLLISION_GROUP_BITS.PROJECTILE_OBJECT,
		},
		{
			id: "bullet",
			name: "Friendly bullet",
			collisionType: COLLISION_GROUP_BITS.PROJECTILE_OBJECT,
			collisionMask:
				COLLISION_GROUP_BITS.WORLD_SHAPE | COLLISION_GROUP_BITS.ENEMY_OBJECT,
		},
	],
	[CollisionGroupPreset.ALL_OPEN]: [
		{
			id: "player",
			collisionType: COLLISION_GROUP_BITS.PLAYER_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.ALL_OBJECT,
		},
		{
			id: "ally",
			collisionType: COLLISION_GROUP_BITS.NPC_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.ALL_OBJECT,
		},
		{
			id: "enemy",
			collisionType: COLLISION_GROUP_BITS.ENEMY_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.ALL_OBJECT,
		},
		{
			id: "bullet",
			collisionType: COLLISION_GROUP_BITS.PROJECTILE_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.ALL_OBJECT,
		},
	],
	[CollisionGroupPreset.ALL_CLOSED]: [
		{
			id: "player",
			collisionType: COLLISION_GROUP_BITS.PLAYER_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
		{
			id: "ally",
			collisionType: COLLISION_GROUP_BITS.NPC_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
		{
			id: "enemy",
			collisionType: COLLISION_GROUP_BITS.ENEMY_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
		{
			id: "bullet",
			collisionType: COLLISION_GROUP_BITS.PROJECTILE_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
	],
	[CollisionGroupPreset.ONE_SIDED_ALLOW]: [
		{
			id: "player",
			collisionType: COLLISION_GROUP_BITS.PLAYER_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
		{
			id: "ally",
			collisionType: COLLISION_GROUP_BITS.NPC_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
		// The bullet's mask names the enemy, but the enemy's mask omits
		// PROJECTILE_OBJECT. The reciprocal physics test therefore rejects
		// the pair: this is the "enemy passes through bullet" misconfiguration.
		{
			id: "enemy",
			collisionType: COLLISION_GROUP_BITS.ENEMY_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.NO_OBJECT,
		},
		{
			id: "bullet",
			collisionType: COLLISION_GROUP_BITS.PROJECTILE_OBJECT,
			collisionMask: COLLISION_GROUP_BITS.ENEMY_OBJECT,
		},
	],
};

/**
 * Error thrown by {@link CollisionGroupValidator#assertPair} and preset setup
 * when a caller explicitly asks for a throwing validation boundary.
 */
export class CollisionGroupValidationError extends Error {
	readonly code: CollisionGroupCodeValue;
	readonly result:
		| CollisionGroupPairDecision
		| Extract<CollisionGroupRegistrationResult, { ok: false }>
		| Extract<CollisionGroupTableReplaceResult, { ok: false }>;

	/**
	 * @param result - The rejected decision or registration result.
	 */
	constructor(
		result:
			| CollisionGroupPairDecision
			| Extract<CollisionGroupRegistrationResult, { ok: false }>
			| Extract<CollisionGroupTableReplaceResult, { ok: false }>,
	) {
		super(`Collision group validation rejected: ${result.code}`);
		this.name = "CollisionGroupValidationError";
		this.code = result.code;
		this.result = result;
	}
}

/**
 * Validates and stores collision groups, evaluates pairs with the engine's
 * reciprocal mask rule, and keeps a bounded observable rejection log.
 *
 * Instances are safe to share between synchronous game systems. Each mutating
 * method completes synchronously; bulk replacement builds a complete next table
 * before publishing it. For cross-worker shared numeric tables use
 * {@link CollisionGroupSharedTable}.
 */
export class CollisionGroupValidator {
	/** Hard-cap-clamped maximum number of distinct groups. */
	readonly maxGroups: number;
	/** Hard-cap-clamped maximum number of retained rejection events. */
	readonly maxRejectionEvents: number;
	/** Monotonic table version, incremented after every committed mutation. */
	version = 0;

	#groups = new Map<string, CollisionGroupRecord>();
	#aliases = new Map<string, string>();
	#events: CollisionGroupRejectionEvent[] = [];
	#rejectionSequence = 0;
	#observerErrors = 0;
	readonly #onRejection: ((event: CollisionGroupRejectionEvent) => void) | null;

	/**
	 * @param options - Capacity and observation options.
	 */
	constructor(options: CollisionGroupValidatorOptions = {}) {
		this.maxGroups = boundedInteger(
			options.maxGroups,
			COLLISION_GROUP_LIMITS.maxGroups,
			1,
			COLLISION_GROUP_LIMITS.maxGroups,
		);
		this.maxRejectionEvents = boundedInteger(
			options.maxRejectionEvents,
			COLLISION_GROUP_LIMITS.defaultMaxRejectionEvents,
			1,
			COLLISION_GROUP_LIMITS.maxRejectionEvents,
		);
		this.#onRejection =
			typeof options.onRejection === "function" ? options.onRejection : null;
	}

	/** Number of distinct canonical groups currently stored. */
	get size(): number {
		return this.#groups.size;
	}

	/** Total number of rejection events emitted, including rotated-out events. */
	get rejectionCount(): number {
		return this.#rejectionSequence;
	}

	/** Number of observer callbacks that threw; validation itself never throws for that reason. */
	get observerErrorCount(): number {
		return this.#observerErrors;
	}

	/**
	 * The zero-allocation physical filter used by `Detector#shouldCollide`.
	 * @param typeA - Body A collision type.
	 * @param maskA - Body A collision mask.
	 * @param typeB - Body B collision type.
	 * @param maskB - Body B collision mask.
	 * @returns `true` when the reciprocal mask tests pass.
	 */
	allowsMasks(
		typeA: unknown,
		maskA: unknown,
		typeB: unknown,
		maskB: unknown,
	): boolean {
		return collisionMasksAllow(typeA, maskA, typeB, maskB);
	}

	/**
	 * Register or upsert one group. A duplicate canonical key updates the
	 * record without consuming another table slot. Invalid definitions and a
	 * full table return a structured failure and emit a rejection event.
	 * @param definition - Group identity and normalized 32-bit masks.
	 * @returns The committed record or a bounded rejection result.
	 */
	registerGroup(definition: unknown): CollisionGroupRegistrationResult {
		const normalized = normalizeCollisionGroupDefinition(definition);
		if ("code" in normalized) {
			const event = this.#reject(
				normalized.code,
				normalized.message,
				normalized.details,
			);
			return {
				ok: false,
				accepted: false,
				code: normalized.code,
				message: normalized.message,
				rejection: event,
			};
		}

		const inputRecord = normalized.record;
		const canonicalKey =
			this.#resolveCanonicalKey(inputRecord.key) ?? inputRecord.key;
		if (
			!this.#groups.has(canonicalKey) &&
			this.#groups.size >= this.maxGroups
		) {
			const message = `Collision group table is full: ${this.#groups.size}/${this.maxGroups} groups.`;
			const event = this.#reject(CollisionGroupCode.TABLE_FULL, message, {
				size: this.#groups.size,
				maxGroups: this.maxGroups,
				attemptedKey: inputRecord.key,
			});
			return {
				ok: false,
				accepted: false,
				code: CollisionGroupCode.TABLE_FULL,
				message,
				rejection: event,
			};
		}

		const record: CollisionGroupRecord = Object.freeze({
			key: canonicalKey,
			name: inputRecord.name,
			type: inputRecord.type,
			mask: inputRecord.mask,
		});
		this.#groups.set(canonicalKey, record);
		for (const [alias, target] of this.#aliases) {
			if (target === canonicalKey) {
				this.#aliases.delete(alias);
			}
		}
		if (record.name !== canonicalKey) {
			this.#aliases.set(record.name, canonicalKey);
		}
		if (inputRecord.key !== canonicalKey && inputRecord.key !== record.name) {
			this.#aliases.set(inputRecord.key, canonicalKey);
		}
		this.version += 1;
		return { ok: true, group: record, version: this.version };
	}

	/**
	 * Atomically validate and replace the whole table. If any definition is
	 * invalid or the unique group count exceeds the cap, the previous table
	 * remains unchanged.
	 * @param definitions - The complete next group table.
	 * @returns The published snapshot or a rejection result.
	 */
	replaceGroups(
		definitions: readonly CollisionGroupDefinition[],
	): CollisionGroupTableReplaceResult {
		if (!Array.isArray(definitions)) {
			const message =
				"Collision group table replacement requires an array of group definitions.";
			const event = this.#reject(CollisionGroupCode.INVALID_GROUP, message, {
				kind: typeof definitions,
			});
			return {
				ok: false,
				code: CollisionGroupCode.INVALID_GROUP,
				message,
				rejection: event,
			};
		}

		const nextGroups = new Map<string, CollisionGroupRecord>();
		for (const definition of definitions) {
			const normalized = normalizeCollisionGroupDefinition(definition);
			if ("code" in normalized) {
				const event = this.#reject(
					normalized.code,
					normalized.message,
					normalized.details,
				);
				return {
					ok: false,
					code: normalized.code,
					message: normalized.message,
					rejection: event,
				};
			}
			nextGroups.set(normalized.record.key, normalized.record);
		}

		if (nextGroups.size > this.maxGroups) {
			const message = `Collision group table has ${nextGroups.size} unique groups; the hard cap is ${this.maxGroups}.`;
			const event = this.#reject(CollisionGroupCode.TABLE_FULL, message, {
				size: nextGroups.size,
				maxGroups: this.maxGroups,
			});
			return {
				ok: false,
				code: CollisionGroupCode.TABLE_FULL,
				message,
				rejection: event,
			};
		}

		const nextAliases = new Map<string, string>();
		for (const record of nextGroups.values()) {
			if (record.name !== record.key) {
				nextAliases.set(record.name, record.key);
			}
		}
		this.#groups = nextGroups;
		this.#aliases = nextAliases;
		this.version += 1;
		const groups = Object.freeze([...nextGroups.values()]);
		return { ok: true, groups, version: this.version };
	}

	/**
	 * Remove a group by canonical key or registered alias.
	 * @param reference - Group id, name, key or record.
	 * @returns `true` when removed; a missing reference is observable.
	 */
	unregisterGroup(reference: unknown): CollisionGroupRegistrationResult {
		const resolved = this.#resolveReference(reference);
		if (resolved.kind !== "group") {
			const code =
				resolved.kind === "invalid"
					? resolved.code
					: CollisionGroupCode.INVALID_GROUP;
			const message =
				resolved.kind === "invalid"
					? resolved.message
					: "Only a stored collision group can be unregistered.";
			const event = this.#reject(
				code,
				message,
				resolved.kind === "invalid" ? resolved.details : undefined,
			);
			return { ok: false, accepted: false, code, message, rejection: event };
		}

		this.#groups.delete(resolved.key);
		for (const [alias, target] of this.#aliases) {
			if (target === resolved.key) {
				this.#aliases.delete(alias);
			}
		}
		this.version += 1;
		return { ok: true, group: resolved.group, version: this.version };
	}

	/** Remove every group. The observation log is retained. */
	clearGroups(): void {
		this.#groups.clear();
		this.#aliases.clear();
		this.version += 1;
	}

	/**
	 * Resolve a stored group without recording a missing-group rejection.
	 * @param reference - Group id, name, key or record.
	 * @returns The frozen record, or `null` when absent.
	 */
	getGroup(reference: unknown): CollisionGroupRecord | null {
		const resolved = this.#resolveReference(reference);
		return resolved.kind === "group" ? resolved.group : null;
	}

	/** Return an immutable-at-call-time array of stored records. */
	snapshotGroups(): readonly CollisionGroupRecord[] {
		return Object.freeze([...this.#groups.values()]);
	}

	/** Return a copy of the bounded rejection log in chronological order. */
	getRejectionEvents(): readonly CollisionGroupRejectionEvent[] {
		return Object.freeze([...this.#events]);
	}

	/** Clear retained rejection events and counters. */
	clearRejectionLog(): void {
		this.#events.length = 0;
		this.#rejectionSequence = 0;
		this.#observerErrors = 0;
	}

	/**
	 * Safe pair evaluation for configuration checks and diagnostic callers.
	 *
	 * Unlike {@link allowsMasks}, this validates raw values, resolves group
	 * references, never throws for hostile getters or missing groups, and
	 * returns a structured decision. The physical detector does not use this
	 * per pair because the extra validation would move the hot path above the
	 * legacy cost.
	 * @param referenceA - Body-like mask object, group key/record or group definition.
	 * @param referenceB - The second reference.
	 * @param options - Optional directional analysis mode.
	 * @returns A frozen decision with code, directions and normalized masks.
	 */
	checkPair(
		referenceA: unknown,
		referenceB: unknown,
		options: CollisionGroupPairOptions = {},
	): CollisionGroupPairDecision {
		try {
			return this.#checkPair(referenceA, referenceB, options);
		} catch (error) {
			const event = this.#reject(
				CollisionGroupCode.UNREADABLE_INPUT,
				"Collision group input could not be read safely.",
				{ error: errorMessage(error) },
			);
			return this.#rejectedDecision(
				CollisionGroupCode.UNREADABLE_INPUT,
				event.message,
				event,
				options.mode ?? CollisionGroupMode.BIDIRECTIONAL,
			);
		}
	}

	/**
	 * Boolean safe pair check. Invalid or missing references return `false`
	 * and emit an observable rejection.
	 * @param referenceA - First group/body reference.
	 * @param referenceB - Second group/body reference.
	 * @param options - Optional directional analysis mode.
	 * @returns Whether the configured filter admits the pair.
	 */
	canCollide(
		referenceA: unknown,
		referenceB: unknown,
		options: CollisionGroupPairOptions = {},
	): boolean {
		return this.checkPair(referenceA, referenceB, options).allowed;
	}

	/**
	 * Evaluate a pair and throw a typed {@link CollisionGroupValidationError}
	 * when it is denied or rejected.
	 * @param referenceA - First group/body reference.
	 * @param referenceB - Second group/body reference.
	 * @param options - Optional directional analysis mode.
	 * @returns The allowed decision.
	 */
	assertPair(
		referenceA: unknown,
		referenceB: unknown,
		options: CollisionGroupPairOptions = {},
	): CollisionGroupPairDecision {
		const decision = this.checkPair(referenceA, referenceB, options);
		if (!decision.allowed) {
			throw new CollisionGroupValidationError(decision);
		}
		return decision;
	}

	/**
	 * Check every unordered pair in the stored table. A reciprocal mismatch
	 * (one mask admits the other category but the reverse does not) is recorded
	 * as a one-sided-filter issue. Both-directions-closed is a valid policy and
	 * is not reported.
	 * @returns Pair count and bounded observable issue events.
	 */
	validateTable(): CollisionGroupTableValidationReport {
		const groups = this.snapshotGroups();
		const issues: CollisionGroupRejectionEvent[] = [];
		let checkedPairs = 0;
		for (let i = 0; i < groups.length; i += 1) {
			for (let j = i; j < groups.length; j += 1) {
				checkedPairs += 1;
				const decision = this.checkPair(groups[i], groups[j]);
				if (decision.code === CollisionGroupCode.ONE_SIDED_FILTER) {
					const event = this.#reject(
						CollisionGroupCode.ONE_SIDED_FILTER,
						`Collision groups "${groups[i].key}" and "${groups[j].key}" have a one-sided mask relationship.`,
						{
							groupA: groups[i].key,
							groupB: groups[j].key,
							aAllowsB: decision.direction.aAllowsB,
							bAllowsA: decision.direction.bAllowsA,
						},
					);
					issues.push(event);
				}
			}
		}
		return Object.freeze({
			ok: true as const,
			valid: issues.length === 0,
			checkedPairs,
			issueCount: issues.length,
			issues: Object.freeze(issues),
		});
	}

	#reject(
		code: CollisionGroupCodeValue,
		message: string,
		details?: Record<string, unknown>,
	): CollisionGroupRejectionEvent {
		const event = Object.freeze({
			sequence: (this.#rejectionSequence += 1),
			code,
			message,
			details: Object.freeze({ ...(details ?? {}) }),
		});
		this.#events.push(event);
		if (this.#events.length > this.maxRejectionEvents) {
			this.#events.splice(0, this.#events.length - this.maxRejectionEvents);
		}
		if (this.#onRejection) {
			try {
				this.#onRejection(event);
			} catch {
				this.#observerErrors += 1;
			}
		}
		return event;
	}

	#resolveCanonicalKey(key: string): string | null {
		if (this.#groups.has(key)) {
			return key;
		}
		const canonical = this.#aliases.get(key);
		return canonical !== undefined && this.#groups.has(canonical)
			? canonical
			: null;
	}

	#resolveReference(reference: unknown): ResolvedReference {
		if (reference === null || reference === undefined) {
			return {
				kind: "invalid",
				code: CollisionGroupCode.MISSING_GROUP,
				message: "Collision group reference is missing.",
			};
		}

		if (typeof reference === "string" || typeof reference === "number") {
			const key = String(reference);
			const canonical = this.#resolveCanonicalKey(key);
			if (canonical === null) {
				return {
					kind: "invalid",
					code: CollisionGroupCode.MISSING_GROUP,
					message: `Collision group "${key}" is not registered.`,
					details: { key },
				};
			}
			return {
				kind: "group",
				key: canonical,
				group: this.#groups.get(canonical) as CollisionGroupRecord,
			};
		}

		if (typeof reference !== "object") {
			return {
				kind: "invalid",
				code: CollisionGroupCode.INVALID_GROUP,
				message:
					"Collision group reference must be a key, record or mask object.",
				details: { kind: typeof reference },
			};
		}

		const container = reference as { body?: unknown };
		if (container.body !== null && typeof container.body === "object") {
			reference = container.body;
		}

		const input = reference as Record<string, unknown>;
		const hasMaskFields = [
			"collisionType",
			"collisionMask",
			"type",
			"mask",
			"category",
			"filterMask",
		].some((field) => Object.prototype.hasOwnProperty.call(input, field));

		if (hasMaskFields) {
			const masks = readDefinitionMasks(input);
			return { kind: "mask", type: masks.type, mask: masks.mask };
		}

		const identity = readGroupIdentity(input);
		if ("code" in identity) {
			return {
				kind: "invalid",
				code: identity.code,
				message: identity.message,
				details: identity.details,
			};
		}

		const canonical = this.#resolveCanonicalKey(identity.key);
		if (canonical === null) {
			return {
				kind: "invalid",
				code: CollisionGroupCode.MISSING_GROUP,
				message: `Collision group "${identity.key}" is not registered.`,
				details: { key: identity.key, name: identity.name },
			};
		}
		return {
			kind: "group",
			key: canonical,
			group: this.#groups.get(canonical) as CollisionGroupRecord,
		};
	}

	#rejectedDecision(
		code: CollisionGroupCodeValue,
		reason: string,
		rejection: CollisionGroupRejectionEvent,
		mode: CollisionGroupModeValue,
	): CollisionGroupPairDecision {
		return Object.freeze({
			allowed: false,
			valid: false,
			verdict: CollisionGroupVerdict.REJECT,
			code,
			reason,
			mode,
			direction: Object.freeze({ aAllowsB: false, bAllowsA: false }),
			version: this.version,
			rejection,
		});
	}

	#checkPair(
		referenceA: unknown,
		referenceB: unknown,
		options: CollisionGroupPairOptions,
	): CollisionGroupPairDecision {
		const resolvedA = this.#resolveReference(referenceA);
		const resolvedB = this.#resolveReference(referenceB);
		if (resolvedA.kind === "invalid") {
			const event = this.#reject(
				resolvedA.code,
				resolvedA.message,
				resolvedA.details,
			);
			return this.#rejectedDecision(
				resolvedA.code,
				resolvedA.message,
				event,
				options.mode ?? CollisionGroupMode.BIDIRECTIONAL,
			);
		}
		if (resolvedB.kind === "invalid") {
			const event = this.#reject(
				resolvedB.code,
				resolvedB.message,
				resolvedB.details,
			);
			return this.#rejectedDecision(
				resolvedB.code,
				resolvedB.message,
				event,
				options.mode ?? CollisionGroupMode.BIDIRECTIONAL,
			);
		}

		const typeA =
			resolvedA.kind === "mask" ? resolvedA.type : resolvedA.group.type;
		const maskA =
			resolvedA.kind === "mask" ? resolvedA.mask : resolvedA.group.mask;
		const typeB =
			resolvedB.kind === "mask" ? resolvedB.type : resolvedB.group.type;
		const maskB =
			resolvedB.kind === "mask" ? resolvedB.mask : resolvedB.group.mask;

		const invalidFields: string[] = [];
		if (!isValidCollisionMask(typeA)) {
			invalidFields.push("typeA.collisionType");
		}
		if (!isValidCollisionMask(maskA)) {
			invalidFields.push("maskA.collisionMask");
		}
		if (!isValidCollisionMask(typeB)) {
			invalidFields.push("typeB.collisionType");
		}
		if (!isValidCollisionMask(maskB)) {
			invalidFields.push("maskB.collisionMask");
		}
		if (invalidFields.length > 0) {
			const message = `Collision pair has out-of-range or non-integer masks: ${invalidFields.join(", ")}.`;
			const event = this.#reject(CollisionGroupCode.INVALID_MASK, message, {
				invalidFields,
			});
			return this.#rejectedDecision(
				CollisionGroupCode.INVALID_MASK,
				message,
				event,
				options.mode ?? CollisionGroupMode.BIDIRECTIONAL,
			);
		}

		const aAllowsB = directionalMaskAllows(typeB, maskA);
		const bAllowsA = directionalMaskAllows(typeA, maskB);
		const mode =
			options.mode === CollisionGroupMode.EITHER
				? CollisionGroupMode.EITHER
				: CollisionGroupMode.BIDIRECTIONAL;
		const allowed =
			mode === CollisionGroupMode.EITHER
				? aAllowsB || bAllowsA
				: aAllowsB && bAllowsA;
		const code = allowed
			? CollisionGroupCode.OK
			: aAllowsB !== bAllowsA
				? CollisionGroupCode.ONE_SIDED_FILTER
				: CollisionGroupCode.CLOSED_FILTER;
		const reason = allowed
			? "Both reciprocal collision mask tests pass."
			: code === CollisionGroupCode.ONE_SIDED_FILTER
				? "Only one direction of the collision mask relationship is set."
				: "Neither reciprocal collision mask test passes.";

		return Object.freeze({
			allowed,
			valid: true,
			verdict: allowed
				? CollisionGroupVerdict.ALLOW
				: CollisionGroupVerdict.DENY,
			code,
			reason,
			mode,
			direction: Object.freeze({ aAllowsB, bAllowsA }),
			masks: Object.freeze({
				typeA: normalizeCollisionMask(typeA),
				maskA: normalizeCollisionMask(maskA),
				typeB: normalizeCollisionMask(typeB),
				maskB: normalizeCollisionMask(maskB),
			}),
			version: this.version,
		});
	}
}

/** Shared default validator used by engine integration and game code. */
export const collisionGroupValidator = new CollisionGroupValidator();

/**
 * Create a validator with an optional capacity/observer configuration.
 * @param options - Validator options.
 * @returns A new empty validator.
 */
export function createCollisionGroupValidator(
	options: CollisionGroupValidatorOptions = {},
): CollisionGroupValidator {
	return new CollisionGroupValidator(options);
}

/**
 * Create a validator preloaded with one of the four required configurations.
 * @param preset - `common`, `all-open`, `all-closed` or `one-sided-allow`.
 * @param options - Capacity and observation options.
 * @returns A committed preset validator.
 */
export function createPresetCollisionGroupValidator(
	preset: CollisionGroupPresetValue,
	options: CollisionGroupValidatorOptions = {},
): CollisionGroupValidator {
	const validator = new CollisionGroupValidator(options);
	const result = validator.replaceGroups(PRESET_GROUPS[preset]);
	if (!result.ok) {
		throw new CollisionGroupValidationError(result);
	}
	return validator;
}

const SHARED_RECORD_STRIDE = 5;
const SHARED_FLAG_ACTIVE = 1;

/**
 * Fixed-capacity numeric group table backed by a typed array. When the buffer
 * is a `SharedArrayBuffer`, worker threads can update and read records without
 * JavaScript object sharing. A writer lock serializes updates and a per-record
 * seqlock makes readers observe complete `(type, mask, key)` records.
 */
export class CollisionGroupSharedTable {
	readonly capacity: number;
	readonly buffer: ArrayBuffer | SharedArrayBuffer;
	readonly isShared: boolean;

	readonly #words: Uint32Array;
	readonly #ints: Int32Array;

	/**
	 * @param options - Capacity, sharing preference or an existing buffer.
	 */
	constructor(options: CollisionGroupSharedTableOptions = {}) {
		this.capacity = boundedInteger(
			options.capacity,
			COLLISION_GROUP_LIMITS.maxGroups,
			1,
			COLLISION_GROUP_LIMITS.maxGroups,
		);
		const wordsNeeded = 1 + this.capacity * SHARED_RECORD_STRIDE;
		const byteLength = wordsNeeded * Uint32Array.BYTES_PER_ELEMENT;
		const requestedBuffer = options.buffer;
		if (
			requestedBuffer !== undefined &&
			requestedBuffer.byteLength >= byteLength
		) {
			this.buffer = requestedBuffer;
		} else if (
			requestedBuffer === undefined &&
			options.shared !== false &&
			typeof SharedArrayBuffer !== "undefined"
		) {
			this.buffer = new SharedArrayBuffer(byteLength);
		} else {
			this.buffer = new ArrayBuffer(byteLength);
		}
		this.isShared =
			typeof SharedArrayBuffer !== "undefined" &&
			this.buffer instanceof SharedArrayBuffer;
		this.#words = new Uint32Array(this.buffer);
		this.#ints = new Int32Array(this.buffer);
	}

	#base(slot: number): number {
		return 1 + slot * SHARED_RECORD_STRIDE;
	}

	#validSlot(slot: unknown): slot is number {
		return (
			typeof slot === "number" &&
			Number.isInteger(slot) &&
			slot >= 0 &&
			slot < this.capacity
		);
	}

	/**
	 * Write one fixed slot. Concurrent writers are serialized by the header
	 * lock; readers use the sequence counter.
	 * @param slot - Zero-based slot below `capacity`.
	 * @param record - The numeric record to write.
	 * @param record.type - The 32-bit category bits.
	 * @param record.mask - The 32-bit acceptance mask.
	 * @param record.key - An optional numeric lookup key.
	 * @returns Write result.
	 */
	setRecord(
		slot: number,
		record: { type: unknown; mask: unknown; key?: unknown },
	): CollisionGroupSharedWriteResult {
		if (!this.#validSlot(slot)) {
			return {
				ok: false,
				code: CollisionGroupCode.TABLE_SLOT_INVALID,
				message: "Collision group slot is outside the fixed table capacity.",
			};
		}
		if (
			!isValidCollisionMask(record.type) ||
			!isValidCollisionMask(record.mask)
		) {
			return {
				ok: false,
				code: CollisionGroupCode.TABLE_RECORD_INVALID,
				message: "Collision group record masks must be 32-bit integers.",
			};
		}
		const rawKey = record.key ?? 0;
		const key = isValidCollisionMask(rawKey) ? rawKey >>> 0 : 0;
		const base = this.#base(slot);
		let locked = false;
		try {
			while (Atomics.compareExchange(this.#ints, 0, 0, 1) !== 0) {
				// Spin briefly; table writes are rare configuration updates.
			}
			locked = true;
			const sequence = Atomics.load(this.#words, base);
			const oddSequence = ((sequence + 1) >>> 0) | 1;
			Atomics.store(this.#words, base, oddSequence);
			Atomics.store(this.#words, base + 1, record.type >>> 0);
			Atomics.store(this.#words, base + 2, record.mask >>> 0);
			Atomics.store(this.#words, base + 3, key);
			Atomics.store(this.#words, base + 4, SHARED_FLAG_ACTIVE);
			Atomics.store(this.#words, base, (oddSequence + 1) >>> 0);
			return { ok: true, slot };
		} finally {
			if (locked) {
				Atomics.store(this.#ints, 0, 0);
				Atomics.notify(this.#ints, 0, 1);
			}
		}
	}

	/**
	 * Read a complete consistent record using the seqlock. Returns `null` when
	 * the slot is invalid, inactive, or a stable read cannot be obtained.
	 * @param slot - Zero-based slot.
	 * @returns The frozen record snapshot or `null`.
	 */
	readRecord(slot: number): CollisionGroupSharedRecord | null {
		if (!this.#validSlot(slot)) {
			return null;
		}
		const base = this.#base(slot);
		for (let attempt = 0; attempt < 256; attempt += 1) {
			const sequenceBefore = Atomics.load(this.#words, base);
			if ((sequenceBefore & 1) === 1) {
				continue;
			}
			const type = Atomics.load(this.#words, base + 1);
			const mask = Atomics.load(this.#words, base + 2);
			const key = Atomics.load(this.#words, base + 3);
			const flags = Atomics.load(this.#words, base + 4);
			const sequenceAfter = Atomics.load(this.#words, base);
			if (sequenceBefore === sequenceAfter) {
				return Object.freeze({
					slot,
					sequence: sequenceBefore,
					type,
					mask,
					key,
					active: (flags & SHARED_FLAG_ACTIVE) === SHARED_FLAG_ACTIVE,
				});
			}
		}
		return null;
	}

	/**
	 * Deactivate and clear a slot under the writer lock.
	 * @param slot - Zero-based slot.
	 * @returns Write result.
	 */
	deleteRecord(slot: number): CollisionGroupSharedWriteResult {
		if (!this.#validSlot(slot)) {
			return {
				ok: false,
				code: CollisionGroupCode.TABLE_SLOT_INVALID,
				message: "Collision group slot is outside the fixed table capacity.",
			};
		}
		const base = this.#base(slot);
		let locked = false;
		try {
			while (Atomics.compareExchange(this.#ints, 0, 0, 1) !== 0) {
				// Spin until the configuration writer lock is free.
			}
			locked = true;
			const sequence = Atomics.load(this.#words, base);
			const oddSequence = ((sequence + 1) >>> 0) | 1;
			Atomics.store(this.#words, base, oddSequence);
			Atomics.store(this.#words, base + 1, 0);
			Atomics.store(this.#words, base + 2, 0);
			Atomics.store(this.#words, base + 3, 0);
			Atomics.store(this.#words, base + 4, 0);
			Atomics.store(this.#words, base, 0);
			return { ok: true, slot };
		} finally {
			if (locked) {
				Atomics.store(this.#ints, 0, 0);
				Atomics.notify(this.#ints, 0, 1);
			}
		}
	}

	/**
	 * Find an active record by numeric key.
	 * @param key - Numeric group key.
	 * @returns The first matching record or `null`.
	 */
	findByKey(key: number): CollisionGroupSharedRecord | null {
		for (let slot = 0; slot < this.capacity; slot += 1) {
			const record = this.readRecord(slot);
			if (record !== null && record.active && record.key === key) {
				return record;
			}
		}
		return null;
	}
}

/**
 * Evaluate two records from a shared table with the same engine predicate.
 * @param table - The fixed shared/regular table.
 * @param slotA - First slot.
 * @param slotB - Second slot.
 * @returns `false` for missing, inactive or non-matching records.
 */
export function collisionSharedSlotsAllow(
	table: CollisionGroupSharedTable,
	slotA: number,
	slotB: number,
): boolean {
	const recordA = table.readRecord(slotA);
	const recordB = table.readRecord(slotB);
	if (
		recordA === null ||
		recordB === null ||
		!recordA.active ||
		!recordB.active
	) {
		return false;
	}
	return collisionMasksAllow(
		recordA.type,
		recordA.mask,
		recordB.type,
		recordB.mask,
	);
}
