/* global setImmediate */
import { parentPort, workerData } from "node:worker_threads";

import {
	COLLISION_GROUP_BITS,
	CollisionGroupSharedTable,
	collisionSharedSlotsAllow,
} from "../../src/physics/collision-group-validator.ts";

const { workerId, iterations, capacity, buffer } = workerData;
const table = new CollisionGroupSharedTable({ buffer, capacity });
const bits = [
	COLLISION_GROUP_BITS.PLAYER_OBJECT,
	COLLISION_GROUP_BITS.NPC_OBJECT,
	COLLISION_GROUP_BITS.ENEMY_OBJECT,
	COLLISION_GROUP_BITS.PROJECTILE_OBJECT,
	COLLISION_GROUP_BITS.WORLD_SHAPE,
	COLLISION_GROUP_BITS.ALL_OBJECT,
];

let writes = 0;
let reads = 0;
let pairChecks = 0;

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

async function readActive(slot) {
	for (let attempt = 0; attempt < 12; attempt += 1) {
		const record = table.readRecord(slot);
		if (record !== null && record.active) {
			return record;
		}
		await yieldToEventLoop();
	}
	return null;
}

async function findActiveKey(key) {
	for (let attempt = 0; attempt < 12; attempt += 1) {
		const record = table.findByKey(key);
		if (record !== null && record.active) {
			return record;
		}
		await yieldToEventLoop();
	}
	return null;
}

async function main() {
	for (let iteration = 0; iteration < iterations; iteration += 1) {
		const slot = (iteration + workerId * 7) % capacity;
		const otherSlot = (slot + 1 + workerId) % capacity;
		const type = bits[(iteration + workerId) % bits.length] >>> 0;
		const mask = bits[(iteration * 3 + workerId) % bits.length] >>> 0;

		const write = table.setRecord(slot, { type, mask, key: slot + 1 });
		if (!write.ok) {
			throw new Error(
				`worker ${workerId} write failed at ${iteration}: ${write.message}`,
			);
		}
		writes += 1;

		const record = await readActive(slot);
		if (record === null || !record.active) {
			throw new Error(
				`worker ${workerId} read an inactive or inconsistent slot ${slot}`,
			);
		}
		reads += 1;

		const allowed = collisionSharedSlotsAllow(table, slot, otherSlot);
		if (typeof allowed !== "boolean") {
			throw new Error(
				`worker ${workerId} received a non-boolean pair decision`,
			);
		}
		pairChecks += 1;

		if (iteration % 997 === 0) {
			const scanned = await findActiveKey(slot + 1);
			if (scanned === null || scanned.key !== slot + 1) {
				throw new Error(`worker ${workerId} key scan failed for slot ${slot}`);
			}
			reads += 1;
		}
	}

	parentPort.postMessage({
		workerId,
		iterations,
		writes,
		reads,
		pairChecks,
		ok: true,
	});
}

main().catch((error) => {
	throw error;
});
