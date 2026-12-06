import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cooldown, save } from "../src/index.js";
import { checksumCooldownRecord } from "../src/system/cooldown.ts";

/**
 * `cooldown` keeps skill cooldowns as absolute expiries under the
 * `cooldowns` key of `save`, recomputed against the current time when they
 * are read back. These run a fake clock through `cooldown.setClock()`, so no
 * waiting is involved.
 */

// the fake "server" time, moved by hand in each test
let now;

const record = (skill, source, expiresAt, duration) => {
	return {
		skill,
		source,
		expiresAt,
		duration,
		checksum: checksumCooldownRecord(skill, source, expiresAt, duration),
	};
};

beforeEach(() => {
	now = 1_000_000;
	cooldown.setClock(() => {
		return now;
	});
	cooldown.clear();
});

afterEach(() => {
	cooldown.clear();
	cooldown.setClock();
	save.remove("cooldowns");
});

describe("cooldown", () => {
	it("counts down from an absolute expiry, not a stored remaining", () => {
		const expiry = cooldown.start("fireball", 5000);

		expect(expiry).toBe(now + 5000);
		expect(cooldown.active("fireball")).toBe(true);

		now += 2000;
		expect(cooldown.remaining("fireball")).toBe(3000);

		now += 3000;
		expect(cooldown.remaining("fireball")).toBe(0);
		expect(cooldown.active("fireball")).toBe(false);
	});

	it("persists the table: skill, expiry, source, checksum", () => {
		cooldown.start("fireball", 5000, "cast");

		const stored = save.cooldowns;
		expect(stored).toHaveLength(1);
		expect(stored[0].skill).toBe("fireball");
		expect(stored[0].source).toBe("cast");
		expect(stored[0].expiresAt).toBe(now + 5000);
		expect(stored[0].checksum).toBe(
			checksumCooldownRecord("fireball", "cast", now + 5000, 5000),
		);
	});

	it("recomputes against the current time when read back", () => {
		cooldown.start("fireball", 5000);

		// the game is closed and reopened 2 seconds later
		now += 2000;
		cooldown.reload();

		expect(cooldown.remaining("fireball")).toBe(3000);
		expect(cooldown.expiresAt("fireball")).toBe(now + 3000);
	});

	it("drops what expired while the game was closed", () => {
		cooldown.start("fireball", 5000);

		now += 6000;
		cooldown.reload();

		expect(cooldown.active("fireball")).toBe(false);
		// and the expired record is pruned from the save
		expect(save.cooldowns).toEqual([]);
	});

	it("a rolled-back system clock never stretches a cooldown past its duration", () => {
		cooldown.start("fireball", 5000);
		now += 4000;
		expect(cooldown.remaining("fireball")).toBe(1000);

		// the player turns the system clock back by a minute and reloads
		now -= 60_000;
		cooldown.reload();

		// the cooldown is still on, but capped at its original duration
		expect(cooldown.remaining("fireball")).toBe(5000);

		// and it still ends at the same absolute moment
		now = 1_005_001;
		expect(cooldown.active("fireball")).toBe(false);
	});

	it("loads a missing table as nothing, without throwing", () => {
		save.remove("cooldowns");

		expect(() => {
			cooldown.reload();
		}).not.toThrow();
		expect(cooldown.active("fireball")).toBe(false);
		expect(cooldown.list()).toEqual([]);
	});

	it("loads a corrupt table as nothing, without throwing", () => {
		save.cooldowns = { not: "a table" };

		expect(() => {
			cooldown.reload();
		}).not.toThrow();
		expect(cooldown.list()).toEqual([]);
	});

	it("drops records that are missing fields", () => {
		save.cooldowns = [
			record("fireball", "cast", now + 5000, 5000),
			{ skill: "dash" }, // missing everything else
			null,
			"fireball",
		];

		cooldown.reload();

		expect(cooldown.list()).toHaveLength(1);
		expect(cooldown.active("fireball")).toBe(true);
		expect(cooldown.active("dash")).toBe(false);
	});

	it("drops records whose checksum does not match", () => {
		cooldown.start("fireball", 5000);

		// a longer expiry pasted into the save by hand
		const tampered = { ...save.cooldowns[0], expiresAt: now + 999_999 };
		save.cooldowns = [tampered];
		cooldown.reload();

		expect(cooldown.active("fireball")).toBe(false);
		expect(save.cooldowns).toEqual([]);
	});

	it("holds one skill on cooldown from several sources at once", () => {
		cooldown.start("fireball", 5000, "cast");
		cooldown.start("fireball", 2000, "silence");

		// the skill is usable when its longest source ends
		expect(cooldown.remaining("fireball")).toBe(5000);
		expect(cooldown.remaining("fireball", "silence")).toBe(2000);

		now += 3000;
		expect(cooldown.active("fireball")).toBe(true);
		expect(cooldown.active("fireball", "silence")).toBe(false);

		// clearing one source leaves the other
		cooldown.clear("fireball", "cast");
		expect(cooldown.active("fireball")).toBe(false);

		cooldown.start("fireball", 5000, "cast");
		cooldown.start("fireball", 2000, "silence");
		cooldown.clear("fireball");
		expect(cooldown.active("fireball")).toBe(false);
		expect(save.cooldowns).toEqual([]);
	});

	it("keeps the sources of different skills apart", () => {
		cooldown.start("fireball", 5000);
		cooldown.start("dash", 1000);

		expect(cooldown.remaining("fireball")).toBe(5000);
		expect(cooldown.remaining("dash")).toBe(1000);

		cooldown.clear("dash");
		expect(cooldown.active("fireball")).toBe(true);
	});

	it("keeps nothing of a cooldown already over the moment it is written", () => {
		expect(cooldown.start("fireball", 0)).toBe(0);
		expect(cooldown.start("dash", -100)).toBe(0);
		expect(cooldown.start("stun", Number.NaN)).toBe(0);

		expect(cooldown.active("fireball")).toBe(false);
		expect(cooldown.list()).toEqual([]);
		// nothing was ever kept, so nothing was ever written
		expect(save.cooldowns ?? []).toEqual([]);
	});

	it("a zero duration clears the running cooldown of that source", () => {
		cooldown.start("fireball", 5000, "cast");
		cooldown.start("fireball", 2000, "silence");

		cooldown.start("fireball", 0, "cast");

		expect(cooldown.active("fireball", "cast")).toBe(false);
		expect(cooldown.remaining("fireball")).toBe(2000);
	});

	it("restarting a cooldown moves its expiry", () => {
		cooldown.start("fireball", 5000);
		now += 4000;
		cooldown.start("fireball", 5000);

		expect(cooldown.remaining("fireball")).toBe(5000);
		expect(save.cooldowns).toHaveLength(1);
	});

	it("moves every expiry together when the clock is aligned to a server's", () => {
		cooldown.start("fireball", 5000);

		// the server turns out to be 10 seconds ahead of the device
		const deviceNow = now;
		cooldown.setClock(() => {
			return now + 10_000;
		});
		now = deviceNow;

		expect(cooldown.active("fireball")).toBe(false);
	});

	it("recomputes 10,000 records in under 30 ms", () => {
		const table = [];
		for (let index = 0; index < 10_000; index++) {
			table.push(record(`skill${index}`, "cast", now + 60_000, 60_000));
		}
		// half of them expired while the game was closed
		for (let index = 0; index < 5_000; index++) {
			table[index] = record(`skill${index}`, "cast", now - 1, 60_000);
		}
		save.cooldowns = table;

		const started = performance.now();
		cooldown.reload();
		const elapsed = performance.now() - started;

		expect(cooldown.active("skill9999")).toBe(true);
		expect(cooldown.active("skill0")).toBe(false);
		expect(cooldown.list()).toHaveLength(5_000);
		expect(elapsed).toBeLessThan(30);
	});
});
