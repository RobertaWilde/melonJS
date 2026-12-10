/* global console, process */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
	CollisionGroupValidator,
	collisionMasksAllow,
} from "../../src/physics/collision-group-validator.ts";

const iterationsPerSample = Number(
	process.env.COLLISION_BENCH_ITERATIONS ?? 500_000,
);
const samples = Number(process.env.COLLISION_BENCH_SAMPLES ?? 61);
const gateRatio = Number(process.env.COLLISION_BENCH_MAX_RATIO ?? 1.05);

const random = (seed) => {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state;
	};
};

const rand = random(76685);
const count = 4096;
const typeA = new Uint32Array(count);
const maskA = new Uint32Array(count);
const typeB = new Uint32Array(count);
const maskB = new Uint32Array(count);
for (let i = 0; i < count; i += 1) {
	typeA[i] = rand();
	maskA[i] = rand();
	typeB[i] = rand();
	maskB[i] = rand();
}

function legacyPredicate(tA, mA, tB, mB) {
	return (mA & tB) !== 0 && (tA & mB) !== 0;
}

function runLegacy(iterations) {
	let checksum = 0;
	for (let i = 0; i < iterations; i += 1) {
		const index = i & (count - 1);
		checksum += Number(
			legacyPredicate(typeA[index], maskA[index], typeB[index], maskB[index]),
		);
	}
	return checksum;
}

const validator = new CollisionGroupValidator();
function runValidatorMethod(iterations) {
	let checksum = 0;
	for (let i = 0; i < iterations; i += 1) {
		const index = i & (count - 1);
		checksum += Number(
			validator.allowsMasks(
				typeA[index],
				maskA[index],
				typeB[index],
				maskB[index],
			),
		);
	}
	return checksum;
}

function runSharedFunction(iterations) {
	let checksum = 0;
	for (let i = 0; i < iterations; i += 1) {
		const index = i & (count - 1);
		checksum += Number(
			collisionMasksAllow(
				typeA[index],
				maskA[index],
				typeB[index],
				maskB[index],
			),
		);
	}
	return checksum;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? (sorted[middle - 1] + sorted[middle]) / 2
		: sorted[middle];
}

const measure = (callback) => {
	const start = performance.now();
	const checksum = callback(iterationsPerSample);
	return { elapsed: performance.now() - start, checksum };
};

for (let i = 0; i < 20; i += 1) {
	runLegacy(100_000);
	runValidatorMethod(100_000);
	runSharedFunction(100_000);
}

const legacySamples = [];
const validatorSamples = [];
const sharedSamples = [];
let legacyChecksum = 0;
let validatorChecksum = 0;
let sharedChecksum = 0;

for (let sample = 0; sample < samples; sample += 1) {
	if (sample % 2 === 0) {
		const legacy = measure(runLegacy);
		const validated = measure(runValidatorMethod);
		const shared = measure(runSharedFunction);
		legacySamples.push(legacy.elapsed);
		validatorSamples.push(validated.elapsed);
		sharedSamples.push(shared.elapsed);
		legacyChecksum += legacy.checksum;
		validatorChecksum += validated.checksum;
		sharedChecksum += shared.checksum;
	} else {
		const validated = measure(runValidatorMethod);
		const legacy = measure(runLegacy);
		const shared = measure(runSharedFunction);
		validatorSamples.push(validated.elapsed);
		legacySamples.push(legacy.elapsed);
		sharedSamples.push(shared.elapsed);
		validatorChecksum += validated.checksum;
		legacyChecksum += legacy.checksum;
		sharedChecksum += shared.checksum;
	}
}

assert.equal(
	validatorChecksum,
	legacyChecksum,
	"validator hot path must return the same decisions",
);
assert.equal(
	sharedChecksum,
	legacyChecksum,
	"shared predicate must return the same decisions",
);

const legacyMedianMs = median(legacySamples);
const validatorMedianMs = median(validatorSamples);
const sharedMedianMs = median(sharedSamples);
const validatorRatio = validatorMedianMs / legacyMedianMs;
const sharedRatio = sharedMedianMs / legacyMedianMs;

console.log(`collision_bench_iterations_per_sample=${iterationsPerSample}`);
console.log(`collision_bench_samples=${samples}`);
console.log(`legacy_median_ms=${legacyMedianMs.toFixed(4)}`);
console.log(`validator_method_median_ms=${validatorMedianMs.toFixed(4)}`);
console.log(`shared_predicate_median_ms=${sharedMedianMs.toFixed(4)}`);
console.log(`validator_overhead_ratio=${validatorRatio.toFixed(4)}`);
console.log(`shared_overhead_ratio=${sharedRatio.toFixed(4)}`);
console.log(
	`ratio_gate=${gateRatio.toFixed(2)} validator_result=${validatorRatio <= gateRatio ? "PASS" : "FAIL"}`,
);

assert.ok(
	validatorRatio <= gateRatio,
	`Collision group validator overhead ratio ${validatorRatio.toFixed(4)} exceeds ${gateRatio}`,
);
