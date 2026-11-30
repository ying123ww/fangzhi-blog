import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLocalBinding } from "./dev.mjs";
import worker from "./index.js";

function scoreClient(database) {
	const DB = createLocalBinding(database);
	const env = { DB, RUNNER_SIGNING_KEY: randomBytes(32).toString("base64url") };
	const origin = "https://ying123ww.github.io";
	const api = (init, path = "/scores") =>
		worker.fetch(new Request("https://scores.example" + path, init), env);
	const post = (path, body) =>
		api(
			{
				method: "POST",
				headers: { Origin: origin, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
			path,
		);
	const start = (runId) => post("/runs/start", { runId });
	const settle = (runId, score, ticket) => post("/scores", { runId, score, ticket });
	const submit = async (runId, score) => {
		const started = await start(runId);
		if (!started.ok) return started;
		return settle(runId, score, (await started.json()).ticket);
	};
	const read = () => api({ headers: { Origin: origin } });
	return { origin, api, start, settle, submit, read };
}

test("anonymous completed runs share a high score and retry idempotently", async (t) => {
	const database = new DatabaseSync(":memory:");
	t.after(() => database.close());
	const { origin, api, submit, read } = scoreClient(database);
	assert.deepEqual(await (await read()).json(), { best: null });
	assert.deepEqual(await (await submit(randomUUID(), 0)).json(), { best: 0, isRecord: true });
	const first = randomUUID();
	const simultaneous = await Promise.all([
		submit(first, 82),
		submit(first, 82),
		submit(randomUUID(), 82),
	]);
	assert(simultaneous.every((r) => r.status === 200));
	for (const response of simultaneous) {
		assert.deepEqual(await response.json(), { best: 82, isRecord: true });
	}
	assert.equal((await submit(first, 10000)).status, 409);
	const best = await read();
	assert.equal(best.headers.get("Access-Control-Allow-Origin"), origin);
	assert.deepEqual(await best.json(), { best: 82 });
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores").get().n, 3);
	assert.equal(
		database.prepare("SELECT COUNT(*) AS n FROM runner_scores WHERE score = 82").get().n,
		2,
	);
	assert.equal(
		database.prepare("SELECT COUNT(*) AS n FROM runner_scores WHERE score = 0").get().n,
		1,
	);
	assert.equal((await submit(randomUUID(), "100")).status, 400);
	assert.equal((await submit(randomUUID(), -1)).status, 400);
	assert.equal((await submit("bad-id", 10)).status, 400);
	assert.equal(
		(
			await api({
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: " ".repeat(513),
			})
		).status,
		413,
	);
	assert.equal(
		(await api({ method: "POST", headers: { Origin: "https://another.example" }, body: "{}" }))
			.status,
		403,
	);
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
	const { submit, settle, read } = scoreClient(database);
	assert.deepEqual(await (await read()).json(), { best: 38 });
	assert.deepEqual(await (await settle(legacyRun, 38)).json(), { best: 38, isRecord: false });
	assert.deepEqual(await (await submit(randomUUID(), 38)).json(), { best: 38, isRecord: true });
	assert.deepEqual(await (await submit(randomUUID(), 40)).json(), { best: 40, isRecord: true });
	assert.deepEqual(await (await scoreClient(database).settle(legacyRun, 38)).json(), {
		best: 40,
		isRecord: false,
	});
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores").get().n, 3);
});

test("a signed anonymous start binds a run to its server clock; stored receipts survive expiry", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-04-01T12:00:00Z") });
	const database = new DatabaseSync(":memory:");
	t.after(() => database.close());
	const { api, start, settle, read } = scoreClient(database);
	const first = randomUUID();
	const second = randomUUID();
	const { ticket, expiresAt } = await (await start(first)).json();
	const secondTicket = (await (await start(second)).json()).ticket;
	assert.equal(expiresAt, "2026-04-08T12:00:00.000Z");
	assert.deepEqual(await (await read()).json(), { best: null });
	assert.equal((await settle(first, 10)).status, 422);
	assert.equal((await settle(first, 10, secondTicket)).status, 403);
	assert.equal((await settle(first, 400, ticket)).status, 422);
	assert.equal((await api({}, "/runs/start")).status, 405);
	t.mock.timers.tick(20_000);
	assert.deepEqual(await (await settle(first, 400, ticket)).json(), { best: 400, isRecord: true });
	t.mock.timers.tick(7 * 24 * 60 * 60 * 1000);
	assert.equal((await settle(second, 100, secondTicket)).status, 410);
	assert.deepEqual(await (await settle(first, 400, ticket)).json(), { best: 400, isRecord: true });
	assert.equal((await settle(first, 401)).status, 409);
	assert.equal(database.prepare("SELECT COUNT(*) AS n FROM runner_scores").get().n, 1);
});

test("a busy start or finish queue leaves capacity for the other stage", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-05-01T12:00:25Z") });
	const database = new DatabaseSync(":memory:");
	t.after(() => database.close());
	const { start, settle, read } = scoreClient(database);
	const runId = randomUUID();
	const { ticket } = await (await start(runId)).json();
	for (let slot = 1; slot < 60; slot++) {
		assert.equal((await start(randomUUID())).status, 200);
	}
	const limited = await start(randomUUID());
	assert.equal(limited.status, 429);
	assert.equal(limited.headers.get("Retry-After"), "35");
	assert.equal(limited.headers.get("Access-Control-Expose-Headers"), "Retry-After");
	assert.deepEqual(await (await read()).json(), { best: null });
	assert.deepEqual(await (await settle(runId, 20, ticket)).json(), { best: 20, isRecord: true });
	t.mock.timers.tick(35_000);
	for (let slot = 0; slot < 60; slot++) {
		assert.equal((await settle(runId, 20, ticket)).status, 200);
	}
	const limitedFinish = await settle(runId, 20, ticket);
	assert.equal(limitedFinish.status, 429);
	assert.equal(limitedFinish.headers.get("Retry-After"), "60");
	assert.equal((await start(randomUUID())).status, 200);
	t.mock.timers.tick(60_000);
	assert.deepEqual(await (await settle(runId, 20, ticket)).json(), { best: 20, isRecord: true });
});

test("an interrupted reader does not block another visitor or discard their cached score", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T12:00:00Z") });
	let queries = 0;
	let available = true;
	const interrupted = Promise.withResolvers();
	const DB = {
		prepare: () => ({
			first: async () => {
				queries++;
				if (queries === 1) return interrupted.promise;
				if (!available) throw new Error("Unavailable");
				return { best: 10 };
			},
		}),
	};
	const read = (database, origin = "https://ying123ww.github.io") =>
		worker.fetch(new Request("https://scores.example/scores", { headers: { Origin: origin } }), {
			DB: database,
		});
	const first = read(DB);
	const second = await read(DB, "http://localhost:4321");
	assert.equal(second.headers.get("Access-Control-Allow-Origin"), "http://localhost:4321");
	assert.equal(second.headers.get("X-Content-Type-Options"), "nosniff");
	assert.deepEqual(await second.json(), { best: 10 });
	interrupted.reject(new Error("First visitor disconnected"));
	assert.equal((await first).status, 503);
	assert.deepEqual(await (await read(DB)).json(), { best: 10 });
	assert.equal(queries, 2);
	const otherDb = { prepare: () => ({ first: () => ({ best: null }) }) };
	assert.deepEqual(await (await read(otherDb)).json(), { best: null });
	t.mock.timers.tick(8000);
	available = false;
	assert.equal((await read(DB)).status, 503);
	available = true;
	assert.deepEqual(await (await read(DB)).json(), { best: 10 });
	assert.equal(queries, 4);
});
