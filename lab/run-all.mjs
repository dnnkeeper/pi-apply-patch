// Run every regression suite in a fresh Node process and aggregate the exit status.
import { spawnSync } from "node:child_process";
import path from "node:path";

const suites = [
	"ambiguity",
	"claims",
	"description",
	"partial-anchors",
	"atomicity",
	"preview",
	"render",
	"verify",
	"e2e-jiti",
];

let failed = 0;
for (const suite of suites) {
	console.log(`\n=== ${suite} ===`);
	const result = spawnSync(process.execPath, [path.join(import.meta.dirname, `${suite}.test.mjs`)], {
		stdio: "inherit",
	});
	if (result.status !== 0) {
		failed += 1;
		console.error(`FAILED: ${suite} (exit ${result.status ?? "signal"})`);
	}
}

console.log(`\n${suites.length - failed}/${suites.length} suites passed`);
process.exit(failed === 0 ? 0 : 1);
