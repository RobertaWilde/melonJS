/* global console, process, URL */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

import { CollisionGroupSharedTable } from "../../src/physics/collision-group-validator.ts";

const workerCount = Number(process.env.COLLISION_CONCURRENCY_WORKERS ?? 4);
const iterationsPerWorker = Number(
	process.env.COLLISION_CONCURRENCY_ITERATIONS ?? 20_000,
);
const capacity = Number(process.env.COLLISION_CONCURRENCY_CAPACITY ?? 32);

if (typeof SharedArrayBuffer === "undefined") {
	throw new Error(
		"SharedArrayBuffer is required for the collision-group concurrency gate",
	);
}

const table = new CollisionGroupSharedTable({ capacity, shared: true });
assert.equal(
	table.isShared,
	true,
	"the shared table must use a SharedArrayBuffer",
);
const startedAt = performance.now();

function runWorker(workerId) {
	const worker = new Worker(
		new URL("./collision-group-concurrency.worker.mjs", import.meta.url),
		{
			workerData: {
				workerId,
				iterations: iterationsPerWorker,
				capacity,
				buffer: table.buffer,
			},
		},
	);

	return new Promise((resolve, reject) => {
		worker.once("message", (message) => resolve(message));
		worker.once("error", reject);
		worker.once("exit", (code) => {
			if (code !== 0) {
				reject(
					new Error(
						`Collision group worker ${workerId} exited with code ${code}`,
					),
				);
			}
		});
	});
}

const messages = await Promise.all(
	Array.from({ length: workerCount }, (_, workerId) => runWorker(workerId)),
);
const elapsedMs = performance.now() - startedAt;

assert.equal(messages.length, workerCount);
let totalWrites = 0;
let totalReads = 0;
let totalPairChecks = 0;
for (const message of messages) {
	assert.equal(message.ok, true);
	assert.equal(message.iterations, iterationsPerWorker);
	totalWrites += message.writes;
	totalReads += message.reads;
	totalPairChecks += message.pairChecks;
}

console.log(
	JSON.stringify({
		workerCount,
		iterationsPerWorker,
		capacity,
		sharedArrayBuffer: true,
		totalWrites,
		totalReads,
		totalPairChecks,
		elapsedMs: Number(elapsedMs.toFixed(2)),
		result: "PASS",
	}),
);
