// Read-only: render both captured bodies with Basalt's /apply-template (no generation) and find the first difference.
import fs from "node:fs";
const key = fs.readFileSync("/home/jkzero/.config/llama/api_key", "utf8").trim();
async function render(file) {
	const b = JSON.parse(fs.readFileSync(file, "utf8"));
	const r = await fetch("http://127.0.0.1:8094/apply-template", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ messages: b.messages, tools: b.tools, reasoning_effort: b.reasoning_effort }) });
	const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j).slice(0, 300));
	return j.prompt ?? j.text ?? j;
}
const live = await render("cmp-live.body.json"), a1 = await render("cmp-attempt1.body.json");
if (typeof live !== "string") { console.log(Object.keys(live)); process.exit(); }
let i = 0; while (i < live.length && live[i] === a1[i]) i++;
console.log("live chars", live.length, "attempt1 chars", a1.length, "first difference at char", i, `(${(100 * i / a1.length).toFixed(2)}% into attempt 1)`);
console.log("live    :", JSON.stringify(live.slice(Math.max(0, i - 150), i + 150)));
console.log("attempt1:", JSON.stringify(a1.slice(Math.max(0, i - 150), i + 150)));
// Same check with attempt 1 rendered at the live effort, to isolate the effort.
const b = JSON.parse(fs.readFileSync("cmp-attempt1.body.json", "utf8")); b.reasoning_effort = "high"; fs.writeFileSync("cmp-attempt1-high.body.json", JSON.stringify(b));
const a1h = await render("cmp-attempt1-high.body.json");
let k = 0; while (k < live.length && live[k] === a1h[k]) k++;
console.log("attempt1 at effort high: first difference at char", k, `(${(100 * k / a1h.length).toFixed(2)}%)`, JSON.stringify(a1h.slice(k - 60, k + 80)));
