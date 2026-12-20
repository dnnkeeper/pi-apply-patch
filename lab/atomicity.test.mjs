// P0 regression suite: cumulative in-memory validation, no partial writes, BOM, fuzzy re-indent.
// Run: node lab/atomicity.test.mjs
import { createJiti } from "jiti";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { applyPatchDetailed, applyPatch, ApplyPatchError, createApplyPatchTool } = await jiti.import("../index.ts");

const ROOT = path.resolve(import.meta.dirname, ".laba");
const P = (body) => `*** Begin Patch\n${body}\n*** End Patch`;
let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
	pass += ok ? 1 : 0;
	fail += ok ? 0 : 1;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !extra ? "" : ` — ${extra}`}`);
};
const read = (name) => readFile(path.join(ROOT, name), "utf-8");

await rm(ROOT, { recursive: true, force: true });
await mkdir(ROOT, { recursive: true });

// 1. Two `*** Update File` sections for the same path compose against the in-memory result.
await writeFile(path.join(ROOT, "dep.txt"), "alpha\nomega\n");
const dep = await applyPatchDetailed(
	ROOT,
	P("*** Update File: dep.txt\n@@\n-alpha\n+ALPHA\n*** Update File: dep.txt\n@@\n-ALPHA\n+BETA"),
);
check("dependent cross-header hunks apply", dep.failures.length === 0, JSON.stringify(dep.failures));
check("dependent cross-header result", (await read("dep.txt")) === "BETA\nomega\n", JSON.stringify(await read("dep.txt")));
check("both steps reported", dep.summaries.length === 2, JSON.stringify(dep.summaries));

// 2. A failing second hunk must not leave the first one on disk (the old validation hole).
await writeFile(path.join(ROOT, "part.txt"), "A\ndelete me\nkeep\n");
const part = await applyPatchDetailed(
	ROOT,
	P("*** Update File: part.txt\n@@\n-delete me\n+gone\n*** Update File: part.txt\n@@\n-delete me\n+DELETE ME"),
);
check("failing hunk rejects the patch", part.failures.length === 1, JSON.stringify(part.failures));
check("no partial success reported", part.hasPartialSuccess === false, String(part.hasPartialSuccess));
check("no file actions reported", part.appliedFiles.length === 0, JSON.stringify(part.appliedFiles));
check("first hunk was not written", (await read("part.txt")) === "A\ndelete me\nkeep\n", JSON.stringify(await read("part.txt")));

// 2b. Same hole across two files: a bad hunk in file B leaves file A untouched.
await writeFile(path.join(ROOT, "two-a.txt"), "alpha\n");
await writeFile(path.join(ROOT, "two-b.txt"), "beta\n");
const two = await applyPatchDetailed(
	ROOT,
	P("*** Update File: two-a.txt\n@@\n-alpha\n+ALPHA\n*** Update File: two-b.txt\n@@\n-nope\n+NOPE"),
);
check("multi-file failure is all-or-nothing", two.failures.length === 1 && two.appliedFiles.length === 0, JSON.stringify(two.failures));
check("file A untouched", (await read("two-a.txt")) === "alpha\n");

// 3. UTF-8 BOM survives an edit of line 1 and of a later line.
await writeFile(path.join(ROOT, "bom1.txt"), "\uFEFFfirst\nsecond\n");
const bom1 = await applyPatchDetailed(ROOT, P("*** Update File: bom1.txt\n@@\n-first\n+FIRST\n second"));
check("BOM line 1 edit applies", bom1.failures.length === 0, JSON.stringify(bom1.failures));
check("BOM survives a line 1 edit", (await read("bom1.txt")).charCodeAt(0) === 0xfeff, JSON.stringify(await read("bom1.txt")));

await writeFile(path.join(ROOT, "bom2.txt"), "\uFEFFfirst\nsecond\n");
const bom2 = await applyPatchDetailed(ROOT, P("*** Update File: bom2.txt\n@@\n-second\n+SECOND"));
check("BOM survives a line 2 edit", bom2.failures.length === 0 && (await read("bom2.txt")).charCodeAt(0) === 0xfeff);

// 4. Leading-whitespace fuzz re-indents added lines and reports it.
await writeFile(path.join(ROOT, "ind.txt"), "function a() {\n    return 1;\n}\n");
const ind = await applyPatchDetailed(ROOT, P("*** Update File: ind.txt\n@@\n function a() {\n-  return 1;\n+  return 2;\n }"));
check("indentation fuzz applies", ind.failures.length === 0, JSON.stringify(ind.failures));
check("added line inherits the file indentation", (await read("ind.txt")).includes("\n    return 2;\n"), JSON.stringify(await read("ind.txt")));
check("fuzz is reported to the model", ind.details.fuzzNotes.some((note) => /re-indented/.test(note)), JSON.stringify(ind.details.fuzzNotes));

// 5. Trailing-whitespace fuzz is reported too.
await writeFile(path.join(ROOT, "trail.txt"), "value = 1;   \n");
const trail = await applyPatchDetailed(ROOT, P("*** Update File: trail.txt\n@@\n-value = 1;\n+value = 2;"));
check("trailing whitespace fuzz applies", trail.failures.length === 0, JSON.stringify(trail.failures));
check("trailing whitespace is reported", trail.details.fuzzNotes.some((note) => /trailing whitespace/.test(note)), JSON.stringify(trail.details.fuzzNotes));

// 6. Context lines are not rewritten: a context line keeps its own (non-preferred) ending.
await writeFile(path.join(ROOT, "mixed.txt"), "a\r\nctx\nc\r\n");
const mixed = await applyPatchDetailed(ROOT, P("*** Update File: mixed.txt\n@@\n a\n ctx\n-c\n+C"));
check("mixed-ending edit applies", mixed.failures.length === 0, JSON.stringify(mixed.failures));
check("context line keeps its LF ending", (await read("mixed.txt")) === "a\r\nctx\nC\r\n", JSON.stringify(await read("mixed.txt")));

// 6b. A file without a final newline keeps that property through edits and appends.
await writeFile(path.join(ROOT, "nonl.txt"), "one\ntwo");
const nonl = await applyPatchDetailed(ROOT, P("*** Update File: nonl.txt\n@@\n-one\n+ONE\n two"));
check("edit without final newline applies", nonl.failures.length === 0, JSON.stringify(nonl.failures));
check("final newline was not added", (await read("nonl.txt")) === "ONE\ntwo", JSON.stringify(await read("nonl.txt")));

await writeFile(path.join(ROOT, "nonl-append.txt"), "one\ntwo");
const nonlAppend = await applyPatchDetailed(ROOT, P("*** Update File: nonl-append.txt\n@@\n one\n two\n+three"));
check("append without final newline applies", nonlAppend.failures.length === 0, JSON.stringify(nonlAppend.failures));
check("appended file still has no final newline", (await read("nonl-append.txt")) === "one\ntwo\nthree", JSON.stringify(await read("nonl-append.txt")));

// 7. A no-op update writes nothing and is reported.
await writeFile(path.join(ROOT, "noop.txt"), "same\n");
const noop = await applyPatchDetailed(ROOT, P("*** Update File: noop.txt\n@@\n-same\n+same"));
check("no-op applies", noop.failures.length === 0, JSON.stringify(noop.failures));
check("no-op is reported", noop.recoveryInstructions.noOps.includes("noop.txt"), JSON.stringify(noop.recoveryInstructions.noOps));

// 8. The legacy applyPatch export now validates too: it throws and writes nothing.
await writeFile(path.join(ROOT, "legacy.txt"), "x\n");
let threw = false;
try {
	await applyPatch(ROOT, P("*** Update File: legacy.txt\n@@\n-nope\n+NOPE"));
} catch (error) {
	threw = error instanceof ApplyPatchError;
}
check("legacy applyPatch throws ApplyPatchError", threw);
check("legacy applyPatch wrote nothing", (await read("legacy.txt")) === "x\n");

// 9. Move to: an existing destination is rejected unless it was deleted in the same patch.
await writeFile(path.join(ROOT, "move-src.txt"), "moved body\n");
await writeFile(path.join(ROOT, "move-dst.txt"), "old destination\n");
const move = await applyPatchDetailed(ROOT, P("*** Update File: move-src.txt\n*** Move to: move-dst.txt"));
check("move onto an existing path is rejected", move.failures.length === 1 && /already exists/.test(move.failures[0].message), JSON.stringify(move.failures));
check("the destination is untouched", (await read("move-dst.txt")) === "old destination\n");
check("the source is untouched", (await read("move-src.txt")) === "moved body\n");

const moveAfterDelete = await applyPatchDetailed(
	ROOT,
	P("*** Delete File: move-dst.txt\n*** Update File: move-src.txt\n*** Move to: move-dst.txt"),
);
check("delete+move in one patch applies", moveAfterDelete.failures.length === 0, JSON.stringify(moveAfterDelete.failures));
check("the moved content is written", (await read("move-dst.txt")) === "moved body\n");
check("the move removes the source", await readFile(path.join(ROOT, "move-src.txt")).then(() => false, () => true));

await writeFile(path.join(ROOT, "move-src2.txt"), "new file body\n");
const moveNew = await applyPatchDetailed(ROOT, P("*** Update File: move-src2.txt\n*** Move to: nested/new/move-dst2.txt"));
check("move to a new nested path applies", moveNew.failures.length === 0, JSON.stringify(moveNew.failures));
check("moved content is written", (await read("nested/new/move-dst2.txt")) === "new file body\n");

// 10. Add File still refuses to overwrite a path that exists at validation time.
await writeFile(path.join(ROOT, "exists.txt"), "keep me\n");
const addExisting = await applyPatchDetailed(ROOT, P("*** Add File: exists.txt\n+new"));
check("Add File over an existing path is rejected", addExisting.failures.length === 1, JSON.stringify(addExisting.failures));
check("existing file is untouched", (await read("exists.txt")) === "keep me\n");

// 11. A concurrent change between validation and commit aborts the write.
await writeFile(path.join(ROOT, "race.txt"), "original\n");
const race = await applyPatchDetailed(ROOT, P("*** Update File: race.txt\n@@\n-original\n+patched"), async () => {
	// Runs after the hunk was validated, before the commit.
	await writeFile(path.join(ROOT, "race.txt"), "changed underneath\n");
});
check("concurrent change aborts the commit", race.failures.length === 1 && /changed on disk/.test(race.failures[0].message), JSON.stringify(race.failures));
check("the patch did not overwrite the concurrent change", (await read("race.txt")) === "changed underneath\n", JSON.stringify(await read("race.txt")));

// 11b. Two patches racing on the same file serialize: one wins, the other aborts.
await writeFile(path.join(ROOT, "conc.txt"), "base\n");
const [concurrentA, concurrentB] = await Promise.all([
	applyPatchDetailed(ROOT, P("*** Update File: conc.txt\n@@\n-base\n+one")),
	applyPatchDetailed(ROOT, P("*** Update File: conc.txt\n@@\n-base\n+two")),
]);
check(
	"exactly one concurrent patch succeeds",
	concurrentA.failures.length + concurrentB.failures.length === 1,
	JSON.stringify([concurrentA.failures, concurrentB.failures]),
);
const concurrentContent = await read("conc.txt");
check("the winner's content survives", concurrentContent === "one\n" || concurrentContent === "two\n", JSON.stringify(concurrentContent));

// 12. Fuzz notes are part of the model-visible tool result, not only render details.
await writeFile(path.join(ROOT, "visible.txt"), "function a() {\n    return 1;\n}\n");
const tool = createApplyPatchTool();
const toolResult = await tool.execute(
	"test-call",
	{ input: P("*** Update File: visible.txt\n@@\n function a() {\n-  return 1;\n+  return 2;\n }") },
	undefined,
	undefined,
	{ cwd: ROOT },
);
const resultText = toolResult.content.map((block) => (typeof block.text === "string" ? block.text : "")).join("\n");
check("fuzz note is in the tool result text", /re-indented/.test(resultText), resultText);
check("the fuzz line starts with the file name", /visible\.txt: line 1/.test(resultText), resultText);

// 13. Binary and oversized files are refused for content edits; Delete still works.
const binaryBytes = Buffer.from([0, 1, 2, 3]);
await writeFile(path.join(ROOT, "bin.dat"), binaryBytes);
const binaryEdit = await applyPatchDetailed(ROOT, P("*** Update File: bin.dat\n@@\n-a\n+b"));
check("binary update is rejected", binaryEdit.failures.length === 1 && /binary|NUL/.test(binaryEdit.failures[0].message), JSON.stringify(binaryEdit.failures));
check("binary file is untouched", Buffer.compare(await readFile(path.join(ROOT, "bin.dat")), binaryBytes) === 0);

const binaryMove = await applyPatchDetailed(ROOT, P("*** Update File: bin.dat\n*** Move to: bin-moved.dat"));
check("binary move is rejected", binaryMove.failures.length === 1 && /binary|NUL/.test(binaryMove.failures[0].message), JSON.stringify(binaryMove.failures));

const binaryDelete = await applyPatchDetailed(ROOT, P("*** Delete File: bin.dat"));
check("binary delete is allowed", binaryDelete.failures.length === 0, JSON.stringify(binaryDelete.failures));
check("binary delete removed the file", await readFile(path.join(ROOT, "bin.dat")).then(() => false, () => true));

await writeFile(path.join(ROOT, "large.txt"), `${"a".repeat(8 * 1024 * 1024)}\ntarget\n`);
const largeEdit = await applyPatchDetailed(ROOT, P("*** Update File: large.txt\n@@\n-target\n+TARGET"));
check("oversized update is rejected", largeEdit.failures.length === 1 && /limit/.test(largeEdit.failures[0].message), JSON.stringify(largeEdit.failures));
check("oversized file is untouched", (await read("large.txt")).endsWith("\ntarget\n"));

await rm(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
