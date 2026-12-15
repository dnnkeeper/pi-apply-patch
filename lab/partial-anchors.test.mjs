// Partial anchors: a context or removed line can match by prefix/suffix/substring so a very long
// line does not have to be quoted in full. Run: node lab/partial-anchors.test.mjs
import { createJiti } from "jiti";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { applyPatchDetailed, APPLY_PATCH_FREEFORM_DESCRIPTION, APPLY_PATCH_LARK_GRAMMAR } = await jiti.import(
	"../index.ts",
);

const ROOT = path.resolve(import.meta.dirname, ".labq");
let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
	pass += ok ? 1 : 0;
	fail += ok ? 0 : 1;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !extra ? "" : ` — ${extra}`}`);
};
const P = (body) => `*** Begin Patch\n${body}\n*** End Patch`;
const read = (name) => readFile(path.join(ROOT, name), "utf-8");
const reset = async (name, content) => {
	await rm(path.join(ROOT, name), { force: true });
	await writeFile(path.join(ROOT, name), content);
};

await rm(ROOT, { recursive: true, force: true });
await mkdir(ROOT, { recursive: true });

// 1. Prefix anchor removes a long line without quoting it.
const longLine = `export const CONFIG = { ${"x".repeat(800)} };`;
await reset("long.ts", `before\n${longLine}\nafter\n`);
{
	const result = await applyPatchDetailed(
		ROOT,
		P("*** Update File: long.ts\n@@\n before\n~-export const CONFIG = {\n+export const CONFIG = short;\n after"),
	);
	const content = await read("long.ts");
	check("prefix anchor applies", result.failures.length === 0, JSON.stringify(result.failures));
	check("prefix anchor replaces the whole long line", content === "before\nexport const CONFIG = short;\nafter\n", content);
}

// 2. Suffix anchor.
await reset("suffix.ts", "head\nconst value = compute(a, b); // UNIQUE_END\n");
{
	const result = await applyPatchDetailed(
		ROOT,
		P("*** Update File: suffix.ts\n@@\n$-// UNIQUE_END\n+replaced"),
	);
	check("suffix anchor applies", result.failures.length === 0, JSON.stringify(result.failures));
	check("suffix anchor replaces the line", (await read("suffix.ts")) === "head\nreplaced\n", await read("suffix.ts"));
}

// 3. Contains anchor.
await reset("contains.ts", "head\nconst value = compute(MIDDLE_TOKEN, 2);\n");
{
	const result = await applyPatchDetailed(
		ROOT,
		P("*** Update File: contains.ts\n@@\n*-MIDDLE_TOKEN\n+replaced"),
	);
	check("contains anchor applies", result.failures.length === 0, JSON.stringify(result.failures));
	check("contains anchor replaces the line", (await read("contains.ts")) === "head\nreplaced\n", await read("contains.ts"));
}

// 4. A partial context line is preserved verbatim, not overwritten with its fragment.
const longContext = `keep ${"y".repeat(500)} END`;
await reset("context.ts", `start\n${longContext}\nold\nend\n`);
{
	const result = await applyPatchDetailed(
		ROOT,
		P("*** Update File: context.ts\n@@\n~ keep y\n-old\n+new"),
	);
	const content = await read("context.ts");
	check("partial context applies", result.failures.length === 0, JSON.stringify(result.failures));
	check("partial context keeps the real line", content.includes(longContext), content);
	check("partial context still changes the target", content.includes("new") && !content.includes("old\n"), content);
}

// 5. Ambiguity: two lines start with the same fragment; default rejects, first mode applies once.
await reset("dup.ts", "dup-one\ndup-two\n");
{
	const result = await applyPatchDetailed(ROOT, P("*** Update File: dup.ts\n@@\n~-dup-\n+replaced"));
	check("partial anchor ambiguity is rejected by default", result.failures.length === 1, JSON.stringify(result.failures));
	check(
		"ambiguity error shows the partial marker",
		/First matching line: ~dup-/.test(result.failures[0]?.message ?? ""),
		result.failures[0]?.message,
	);
	check("rejected partial patch writes nothing", (await read("dup.ts")) === "dup-one\ndup-two\n", await read("dup.ts"));
	const first = await applyPatchDetailed(ROOT, P("*** Update File: dup.ts\n@@\n~-dup-\n+replaced"), undefined, {
		rejectAmbiguous: false,
	});
	check("ambiguous=first applies a partial anchor", first.failures.length === 0, JSON.stringify(first.failures));
	check("ambiguous=first edits the first line", (await read("dup.ts")) === "replaced\ndup-two\n", await read("dup.ts"));
}

// 6. Existing lines that start with a marker character stay exact when written after the diff sign.
await reset("literal.md", "~~strike~~\n~$HOME\n");
{
	const result = await applyPatchDetailed(
		ROOT,
		P("*** Update File: literal.md\n@@\n-~~strike~~\n+plain\n-~$HOME\n+home"),
	);
	check("literal marker-looking lines still match exactly", result.failures.length === 0, JSON.stringify(result.failures));
	check("literal lines were replaced", (await read("literal.md")) === "plain\nhome\n", await read("literal.md"));
}

// 7. A partial added line is a parse error, and an empty fragment is rejected.
{
	const added = await applyPatchDetailed(ROOT, P("*** Update File: literal.md\n@@\n~+nope")).catch((error) => error);
	check("partial '+' line is rejected", added instanceof Error && /cannot be partial/.test(added.message), String(added));
	const empty = await applyPatchDetailed(ROOT, P("*** Update File: literal.md\n@@\n~-")).catch((error) => error);
	check("empty fragment is rejected", empty instanceof Error && /has no text/.test(empty.message), String(empty));
}

// 8. CRLF files: the partial anchor works and the file keeps its endings.
await reset("crlf.txt", "head\r\nconst long = A_UNIQUE_TOKEN_B;\r\ntail\r\n");
{
	const result = await applyPatchDetailed(
		ROOT,
		P("*** Update File: crlf.txt\n@@\n*-A_UNIQUE_TOKEN_B\n+short"),
	);
	const content = await read("crlf.txt");
	check("partial anchor works on CRLF", result.failures.length === 0, JSON.stringify(result.failures));
	check("CRLF endings survive", content === "head\r\nshort\r\ntail\r\n", JSON.stringify(content));
}

// 9. The prompt and grammar teach the syntax.
check("description documents partial anchors", /~-/.test(APPLY_PATCH_FREEFORM_DESCRIPTION) && /partial/i.test(APPLY_PATCH_FREEFORM_DESCRIPTION));
check("grammar accepts partial lines", APPLY_PATCH_LARK_GRAMMAR.includes('"~"') && APPLY_PATCH_LARK_GRAMMAR.includes('"$"') && APPLY_PATCH_LARK_GRAMMAR.includes('"*"'));

await rm(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
