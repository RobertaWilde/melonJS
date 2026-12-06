import { BOOT, once } from "./event.js";
import save from "./save.ts";

/**
 * One cooldown, as {@link cooldown} keeps it and as it is saved: the skill,
 * the absolute moment the cooldown ends, where the cooldown came from, and a
 * checksum of the three (and of the duration) that a tampered or corrupted
 * record fails on load.
 *
 * `expiresAt` is an absolute moment on the clock {@link CooldownAPI.setClock | cooldown.setClock()}
 * installs — `Date.now()`'s by default, the server's once aligned — never a
 * remaining duration, so a cooldown started in one session ends at the same
 * real moment in the next.
 */
export interface CooldownRecord {
	/** the skill on cooldown, as handed to {@link CooldownAPI.start | cooldown.start()} */
	skill: string;
	/**
	 * what put the skill on cooldown ("cast", an item, a debuff…). One skill
	 * can be on cooldown from several sources at once; it is usable again
	 * when every one of them has ended.
	 */
	source: string;
	/** the absolute moment the cooldown ends, in milliseconds on the aligned clock */
	expiresAt: number;
	/**
	 * how long the cooldown was started for, in milliseconds. Caps what a
	 * rolled-back system clock can stretch the cooldown to.
	 */
	duration: number;
	/**
	 * integrity check over the other fields; a record whose checksum does
	 * not match is dropped on load
	 */
	checksum: number;
}

/**
 * A clock for {@link CooldownAPI.setClock | cooldown.setClock()}: the current
 * time in milliseconds, as `Date.now()` returns it.
 */
export type CooldownClock = () => number;

/** the `save` key the table is kept under */
const SAVE_KEY = "cooldowns";

/** the source of a cooldown started without one */
const DEFAULT_SOURCE = "default";

/**
 * the current time; `Date.now()` until `setClock()` aligns it, to a server's
 * clock for example
 */
let clock: CooldownClock = Date.now;

/** the live table, by `skill` and `source`; what `save` holds mirrors it */
const records = new Map<string, CooldownRecord>();

/** whether the table was read back from `save` (and recomputed) already */
let loaded = false;

/**
 * the map key of one record
 * @ignore
 * @internal
 */
function keyOf(skill: string, source: string): string {
	return `${skill}\n${source}`;
}

/**
 * The checksum of a record's fields: FNV-1a over them, so a record edited in
 * the storage — a longer expiry pasted back in, a hand-written save — does
 * not survive a load. Exported for the engine's tests; not part of the public
 * API.
 * @ignore
 * @internal
 */
export function checksumCooldownRecord(
	skill: string,
	source: string,
	expiresAt: number,
	duration: number,
): number {
	const text = `${skill}|${source}|${expiresAt}|${duration}`;
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

/**
 * whether a loaded entry is a whole, untampered record
 * @ignore
 * @internal
 */
function isRecord(value: unknown): value is CooldownRecord {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.skill === "string" &&
		typeof entry.source === "string" &&
		typeof entry.expiresAt === "number" &&
		Number.isFinite(entry.expiresAt) &&
		typeof entry.duration === "number" &&
		entry.duration > 0 &&
		entry.checksum ===
			checksumCooldownRecord(
				entry.skill,
				entry.source,
				entry.expiresAt,
				entry.duration,
			)
	);
}

/**
 * write the table back to `save`
 * @ignore
 * @internal
 */
function persist() {
	save[SAVE_KEY] = [...records.values()];
}

/**
 * Rebuild the live table from what was loaded, against the current time: a
 * record that is missing fields, fails its checksum or has already expired
 * is dropped. Reading 10,000 records back is a few milliseconds.
 * @ignore
 * @internal
 * @param stored - what `save` holds under the key
 */
function recompute(stored: unknown) {
	records.clear();
	const now = clock();
	let kept = 0;
	if (Array.isArray(stored)) {
		for (const entry of stored) {
			if (isRecord(entry) && entry.expiresAt > now) {
				records.set(keyOf(entry.skill, entry.source), entry);
				kept++;
			}
		}
	}
	// write back only when something was dropped, so a clean load of a large
	// table does not pay for a save it does not need
	if (!Array.isArray(stored) || kept !== stored.length) {
		persist();
	}
}

/**
 * read the table back from `save` once, recomputing it against now
 * @ignore
 * @internal
 */
function ensureLoaded() {
	if (loaded) {
		return;
	}
	loaded = true;
	save.add({ [SAVE_KEY]: [] });
	recompute(save[SAVE_KEY]);
}

// `save` re-reads its storage on boot; re-read (and recompute) on next access
once(BOOT, () => {
	loaded = false;
});

/**
 * what is left of one record, in milliseconds: never below 0, and never more
 * than the duration it was started for — a system clock turned back between
 * sessions stretches a cooldown only up to that
 * @ignore
 * @internal
 */
function leftOf(record: CooldownRecord): number {
	return Math.min(Math.max(record.expiresAt - clock(), 0), record.duration);
}

/**
 * The shape of the {@link cooldown} namespace.
 */
export interface CooldownAPI {
	/**
	 * Align every cooldown with a clock other than the device's — the
	 * server's, so a player cannot refresh a cooldown by changing the system
	 * time or by playing from another device. The expiries are absolute
	 * moments on this clock, so aligning it moves them all together.
	 * @param clock - the current time in milliseconds; `Date.now()` when
	 * omitted. Called on every read, so make it cheap: fetch the server time
	 * once, keep the offset, and hand back `Date.now() + offset`
	 * @example
	 * // align with the server once, at boot
	 * const serverNow = await (await fetch("/api/time")).json();
	 * const offset = serverNow - Date.now();
	 * cooldown.setClock(() => Date.now() + offset);
	 */
	setClock(clock?: CooldownClock): void;

	/**
	 * Put a skill on cooldown until `duration` milliseconds from now, as an
	 * absolute expiry on the aligned clock; starting it again restarts it.
	 * A duration of 0 or less is over the moment it is written: nothing is
	 * kept, and any cooldown of the same skill and source is cleared.
	 * @param skill - the skill, as the game names it
	 * @param duration - how long the cooldown lasts, in milliseconds
	 * @param source - what puts it on cooldown, so several sources can hold
	 * the same skill on cooldown at once
	 * @returns the absolute expiry, or 0 when nothing was kept
	 * @example
	 * // a fireball every 5 seconds, and a silence that holds it 2 more
	 * cooldown.start("fireball", 5000, "cast");
	 * cooldown.start("fireball", 2000, "silence");
	 */
	start(skill: string, duration: number, source?: string): number;

	/**
	 * What is left of a skill's cooldown, in milliseconds: the longest of
	 * its sources', or one source's when given; 0 when the skill is usable.
	 * @param skill - the skill
	 * @param source - one source to ask for, or every source when omitted
	 */
	remaining(skill: string, source?: string): number;

	/**
	 * The absolute moment a skill's cooldown ends, on the aligned clock: the
	 * latest of its sources', or one source's when given; 0 when the skill
	 * is usable.
	 * @param skill - the skill
	 * @param source - one source to ask for, or every source when omitted
	 */
	expiresAt(skill: string, source?: string): number;

	/**
	 * Whether a skill is still on cooldown.
	 * @param skill - the skill
	 * @param source - one source to ask for, or every source when omitted
	 */
	active(skill: string, source?: string): boolean;

	/**
	 * Clear cooldowns: one source of one skill, every source of one skill,
	 * or every cooldown at all.
	 * @param skill - the skill; every cooldown when omitted
	 * @param source - one source of the skill, or every source when omitted
	 */
	clear(skill?: string, source?: string): void;

	/**
	 * The cooldowns still running, as copies of their records: what a
	 * cooldown bar or a debug view draws.
	 */
	list(): CooldownRecord[];

	/**
	 * Read the saved table back and recompute it against the current time:
	 * what {@link cooldown} does by itself on the first read of a session,
	 * made explicit for after {@link SaveAPI.setStorage | save.setStorage()}
	 * has swapped the storage under it.
	 */
	reload(): void;
}

/**
 * Skill cooldowns that survive a restart, kept under the `cooldowns` key of
 * {@link save} — in `localStorage` by default, in a platform's cloud save
 * once {@link SaveAPI.setStorage | save.setStorage()} points there.
 *
 * A cooldown is saved as the absolute moment it ends, not a remaining
 * duration, so restarting the game — or the player reloading the page to
 * dodge a cooldown — does not move it. The table is read back and recomputed
 * against the current time on the first read of a session: what expired
 * while the game was closed is already over.
 *
 * The moments are taken from `Date.now()` until
 * {@link CooldownAPI.setClock | cooldown.setClock()} hands in a clock aligned
 * with the server's, which keeps every device — and every attempt to change
 * one — on the same expiries.
 * @example
 * import { cooldown } from "melonjs";
 *
 * // align with the server once, at boot
 * const serverNow = await (await fetch("/api/time")).json();
 * const offset = serverNow - Date.now();
 * cooldown.setClock(() => Date.now() + offset);
 *
 * // cast: 5 seconds of cooldown, kept across a restart
 * if (!cooldown.active("fireball")) {
 *     castFireball();
 *     cooldown.start("fireball", 5000);
 * }
 *
 * // a cooldown bar: what is left, out of how long it was
 * const left = cooldown.remaining("fireball");
 */
const cooldown: CooldownAPI = {
	setClock(newClock?: CooldownClock) {
		clock = newClock ?? Date.now;
	},

	start(skill: string, duration: number, source = DEFAULT_SOURCE) {
		ensureLoaded();
		const key = keyOf(skill, source);
		if (!(duration > 0)) {
			// over the moment it is written: nothing to keep
			if (records.delete(key)) {
				persist();
			}
			return 0;
		}
		const expiresAt = clock() + duration;
		records.set(key, {
			skill,
			source,
			expiresAt,
			duration,
			checksum: checksumCooldownRecord(skill, source, expiresAt, duration),
		});
		persist();
		return expiresAt;
	},

	remaining(skill: string, source?: string) {
		ensureLoaded();
		if (source !== undefined) {
			const record = records.get(keyOf(skill, source));
			return record === undefined ? 0 : leftOf(record);
		}
		let longest = 0;
		for (const record of records.values()) {
			if (record.skill === skill) {
				longest = Math.max(longest, leftOf(record));
			}
		}
		return longest;
	},

	expiresAt(skill: string, source?: string) {
		ensureLoaded();
		if (source !== undefined) {
			const record = records.get(keyOf(skill, source));
			return record === undefined || leftOf(record) === 0
				? 0
				: record.expiresAt;
		}
		let latest = 0;
		for (const record of records.values()) {
			if (record.skill === skill && leftOf(record) > 0) {
				latest = Math.max(latest, record.expiresAt);
			}
		}
		return latest;
	},

	active(skill: string, source?: string) {
		return this.remaining(skill, source) > 0;
	},

	clear(skill?: string, source?: string) {
		ensureLoaded();
		if (skill === undefined) {
			if (records.size > 0) {
				records.clear();
				persist();
			}
			return;
		}
		if (source !== undefined) {
			if (records.delete(keyOf(skill, source))) {
				persist();
			}
			return;
		}
		let removed = false;
		for (const [key, record] of records) {
			if (record.skill === skill) {
				records.delete(key);
				removed = true;
			}
		}
		if (removed) {
			persist();
		}
	},

	list() {
		ensureLoaded();
		const now: CooldownRecord[] = [];
		for (const record of records.values()) {
			if (leftOf(record) > 0) {
				now.push({ ...record });
			}
		}
		return now;
	},

	reload() {
		loaded = false;
		ensureLoaded();
	},
};

export default cooldown;
