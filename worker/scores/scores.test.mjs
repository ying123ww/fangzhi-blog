import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLocalBinding } from "./dev.mjs";
import worker from "./index.js";

function scoreClient(database) {
	const DB = createLocalBinding(database);
	const origin = "https://ying123ww.github.io";
	const api = (init) => worker.fetch(new Request("https://scores.example/scores", init), { DB });
	const submit = (runId, score) => api({
		method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify({ runId, score }),
	});
	const read = () => api({ headers: { Origin: origin } });
	return { origin, api, submit, read };
}

test("anonymous completed runs share a high score and retry idempotently", async (t) => {
	const database = new DatabaseSync(":memory:");
	t.after(() => database.close());
	const { origin, api, submit, read } = scoreClient(database);
	assert.deepEqual(await (await read()).json(), { best: null });
	assert.deepEqual(await (await submit(randomUUID(), 0)).json(), { best: 0, isRecord: true });
	const first = randomUUID();
	const simultaneous = await Promise.all([submit(first, 82), submit(first, 82), submit(randomUUID(), 82)]);
	assert(simultaneous.every(r => r.status === 200));
	for (const response of simultaneous) {
		assert.deepEqual(await response.json(), { best: 82, isRecord: true });
	}
	assert.equal((await submit(first, 10000)).status, 409);
	const best = await read();
	assert.equal(best.headers.get("Access-Control-Allow-Origin"), origin);
	assert.deepEqual(await best.json(), { best: 82 });
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores").get().n, 3);
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores WHERE score = 82").get().n, 2);
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores WHERE score = 0").get().n, 1);
	assert.equal((await submit(randomUUID(), "100")).status, 400);
	assert.equal((await submit(randomUUID(), -1)).status, 400);
	assert.equal((await submit("bad-id", 10)).status, 400);
	assert.equal((await api({ method: "POST", headers: { "Content-Type": "application/json" }, body: " ".repeat(513) })).status, 413);
	assert.equal((await api({ method: "POST", headers: { Origin: "https://another.example" }, body: "{}" })).status, 403);
	assert.equal((await api({ method: "OPTIONS", headers: { Origin: origin } })).status, 204);
	const lower = randomUUID();
	assert.deepEqual(await (await submit(lower, 81)).json(), { best: 82, isRecord: false });
	assert.deepEqual(await (await submit(randomUUID(), 100)).json(), { best: 100, isRecord: true });
	assert.deepEqual(await (await submit(first, 82)).json(), { best: 100, isRecord: true });
	assert.deepEqual(await (await submit(lower, 81)).json(), { best: 100, isRecord: false });
	assert.deepEqual(await (await read()).json(), { best: 100 });
});

test("existing scores survive migration without becoming newly awarded records", async (t) => {
	const database = new DatabaseSync(":memory:");
	t.after(() => database.close());
	database.exec(readFileSync(new URL("./migrations/0001_scores.sql", import.meta.url), "utf8"));
	database.exec("PRAGMA user_version = 1");
	const legacyRun = randomUUID();
	database.prepare("INSERT INTO runner_scores (run_id, score) VALUES (?, ?)").run(legacyRun, 38);
	const { submit, read } = scoreClient(database);
	assert.deepEqual(await (await read()).json(), { best: 38 });
	assert.deepEqual(await (await submit(legacyRun, 38)).json(), { best: 38, isRecord: false });
	assert.deepEqual(await (await submit(randomUUID(), 38)).json(), { best: 38, isRecord: true });
	assert.deepEqual(await (await submit(randomUUID(), 40)).json(), { best: 40, isRecord: true });
	assert.deepEqual(await (await scoreClient(database).submit(legacyRun, 38)).json(), {
		best: 40, isRecord: false,
	});
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores").get().n, 3);
});
