import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLocalBinding } from "./dev.mjs";
import worker from "./index.js";

test("anonymous completed runs share a high score and retry idempotently", async (t) => {
	const database = new DatabaseSync(":memory:");
	t.after(() => database.close());
	const DB = createLocalBinding(database);
	const origin = "https://ying123ww.github.io";
	const api = (init) => worker.fetch(new Request("https://scores.example/scores", init), { DB });
	const submit = (runId, score) => api({
		method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify({ runId, score }),
	});
	const read = () => api({ headers: { Origin: origin } });
	assert.deepEqual(await (await read()).json(), { best: null });
	assert.deepEqual(await (await submit(randomUUID(), 0)).json(), { best: 0 });
	const first = randomUUID();
	const simultaneous = await Promise.all([submit(first, 82), submit(first, 82), submit(randomUUID(), 82)]);
	assert(simultaneous.every(r => r.status === 200));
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
	assert.equal((await submit(randomUUID(), 100)).status, 200);
	assert.deepEqual(await (await read()).json(), { best: 100 });
});
