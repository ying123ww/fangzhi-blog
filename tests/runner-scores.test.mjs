import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const endpoint = "https://scores.example.test/scores";
const pendingPrefix = `fangzhi-runner-pending:${encodeURIComponent(endpoint)}:`;
const localPrefix = `fangzhi-runner-local:${encodeURIComponent(endpoint)}:`;
const firstId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const legacyId = "00000000-0000-4000-8000-000000000003";
const ticket = { ticket: "mock-ticket", expiresAt: "2026-12-07T00:00:00.000Z" };

function moduleUrl(path, replacements = {}) {
	let source = readFileSync(new URL(path, import.meta.url), "utf8");
	for (const [token, value] of Object.entries(replacements)) {
		source = source.replace(token, JSON.stringify(value));
	}
	const { outputText } = ts.transpileModule(source, {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
	});
	return `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`;
}

const { mountRunnerScores } = await import(
	moduleUrl("../src/scripts/runner-scores.ts", {
		'"@/scripts/runner-score-request"': moduleUrl("../src/scripts/runner-score-request.ts"),
		'"@/utils/runnerRecord"': moduleUrl("../src/utils/runnerRecord.ts"),
		"import.meta.env.PUBLIC_RUNNER_SCORES_URL": endpoint,
	})
);

const yieldToPromises = () => new Promise((resolve) => setImmediate(resolve));

function browser(t, storage = new Map()) {
	const queue = [];
	const timers = new Map();
	const handlers = new Map();
	const document = {
		hidden: false,
		addEventListener: (name, callback) => handlers.set(name, callback),
	};
	const navigator = { onLine: true };
	const rootStatus = { textContent: "" };
	const bestOutput = { textContent: "—", dataset: {}, removeAttribute() {} };
	const root = { querySelector: (name) => (name === "[data-runner-sync]" ? rootStatus : null) };
	const records = [];
	let clock = Date.parse("2026-11-30T00:00:00Z");
	let timerId = 0;
	const mockedGlobals = {
		location: { hostname: "blog.example.test" },
		navigator,
		document,
		localStorage: {
			get length() {
				return storage.size;
			},
			key: (index) => Array.from(storage.keys())[index] ?? null,
			getItem: (key) => storage.get(key) ?? null,
			setItem: (key, value) => storage.set(key, value),
			removeItem: (key) => storage.delete(key),
		},
		window: {
			addEventListener: (name, callback) => handlers.set(name, callback),
			clearTimeout: (id) => timers.delete(id),
			setTimeout(callback, ms) {
				timers.set(++timerId, { at: clock + ms, callback });
				return timerId;
			},
			setInterval() {},
		},
		performance: { now: () => clock - Date.parse("2026-11-30T00:00:00Z") },
		fetch: (url, options) =>
			new Promise((resolve) =>
				queue.push({
					method: options.method ?? "GET",
					path: new URL(url).pathname,
					body: options.body && JSON.parse(options.body),
					resolve,
				}),
			),
	};
	for (const [name, value] of Object.entries(mockedGlobals)) {
		const original = Object.getOwnPropertyDescriptor(globalThis, name);
		t.after(() => {
			if (original) Object.defineProperty(globalThis, name, original);
			else delete globalThis[name];
		});
		Object.defineProperty(globalThis, name, { configurable: true, value });
	}
	t.mock.method(Date, "now", () => clock);
	return {
		document,
		navigator,
		storage,
		rootStatus,
		bestOutput,
		records,
		mount() {
			return mountRunnerScores(root, bestOutput, (id) => records.push(id));
		},
		event(name, event) {
			handlers.get(name)?.(event);
		},
		async advance(ms) {
			clock += ms;
			for (const [id, timer] of timers) {
				if (timer.at <= clock) {
					timers.delete(id);
					timer.callback();
				}
			}
			await yieldToPromises();
		},
		request(method, path) {
			const request = queue.shift();
			assert.equal(request?.method, method);
			assert.equal(request?.path, path);
			return request;
		},
		assertNoRequest() {
			assert.equal(queue.length, 0);
		},
	};
}

async function reply(request, body, status = 200, headers = undefined) {
	request.resolve(Response.json(body, { status, headers }));
	await yieldToPromises();
}

test("the original local best survives reload; unfinished progress stays local", async (t) => {
	const app = browser(
		t,
		new Map([
			[localPrefix + legacyId, "343"],
			[localPrefix + firstId, "521"],
			[pendingPrefix + firstId, JSON.stringify({ score: 521, ticket: ticket.ticket })],
		]),
	);
	app.navigator.onLine = false;
	const scores = app.mount();
	assert.match(app.rootStatus.textContent, /本机保留的最高成绩 343/);
	assert.match(app.rootStatus.textContent, /待确认（最高 521）/);
	scores.start();
	scores.checkpoint(410);
	const unfinishedEntries = [...app.storage.values()].filter((value) =>
		value.includes("unfinished"),
	);
	assert.deepEqual(unfinishedEntries.map(JSON.parse), [{ score: 410, unfinished: true }]);
	app.assertNoRequest();
	app.mount();
	assert.match(app.rootStatus.textContent, /本机保留的最高成绩 343/);
	assert.match(app.rootStatus.textContent, /未结算最高得分 410/);
	assert.equal(app.storage.get(localPrefix + legacyId), "343");
	app.assertNoRequest();
});

test("score and start requests use independent Retry-After deadlines", async (t) => {
	const app = browser(
		t,
		new Map([[pendingPrefix + firstId, JSON.stringify({ score: 20, ticket: ticket.ticket })]]),
	);
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	await reply(app.request("POST", "/scores"), { error: "rate_limited" }, 429, {
		"Retry-After": "2",
	});
	assert.match(app.rootStatus.textContent, /结算请求暂时达到频率上限/);

	scores.start();
	const start = app.request("POST", "/runs/start");
	assert.match(app.rootStatus.textContent, /正在连接全站计分/);
	await reply(start, ticket);
	assert.match(app.rootStatus.textContent, /本局具备全站计分资格/);
	const finished = scores.submit(30);
	assert.equal(finished, start.body.runId);
	assert.ok(app.storage.has(pendingPrefix + finished));

	scores.start();
	await reply(app.request("POST", "/runs/start"), { error: "rate_limited" }, 429, {
		"Retry-After": "10",
	});
	assert.match(app.rootStatus.textContent, /开局请求暂时达到频率上限/);
	app.assertNoRequest();
	await app.advance(2000);
	await reply(app.request("POST", "/scores"), { best: 269, isRecord: false });
	await reply(app.request("POST", "/scores"), { best: 269, isRecord: false });
	assert.equal(app.storage.has(pendingPrefix + finished), false);
	scores.start();
	await yieldToPromises();
	assert.match(app.rootStatus.textContent, /开局请求暂时达到频率上限/);
	app.assertNoRequest();
});

test("a low receipt leaves the score queued and an overtaken record does not celebrate", async (t) => {
	const app = browser(t);
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	scores.start();
	await reply(app.request("POST", "/runs/start"), ticket);
	const runId = scores.submit(343);
	const initial = app.request("POST", "/scores");
	await reply(initial, { best: 269, isRecord: true });
	assert.ok(app.storage.has(pendingPrefix + runId));
	assert.deepEqual(app.records, []);

	app.navigator.onLine = false;
	app.event("offline");
	app.navigator.onLine = true;
	app.event("online");
	await reply(app.request("GET", "/scores"), { best: 350 });
	const retry = app.request("POST", "/scores");
	assert.deepEqual(retry.body, initial.body);
	await reply(retry, { best: 350 });
	assert.ok(app.storage.has(pendingPrefix + runId));
	await app.advance(30_000);
	await reply(app.request("POST", "/scores"), { best: 350, isRecord: true });
	assert.equal(app.bestOutput.textContent, "350");
	assert.equal(app.storage.has(pendingPrefix + runId), false);
	assert.deepEqual(app.records, []);
});

test("older live reads, snapshots, and receipts cannot replace a verified higher score", async (t) => {
	const app = browser(t);
	const verifiedAt = "2026-11-29T12:00:00.000Z";
	app.bestOutput.textContent = "343";
	app.bestOutput.dataset.checkedAt = verifiedAt;
	app.bestOutput.dataset.snapshotUrl = "https://blog.example.test/runner-record.json";
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	assert.equal(app.bestOutput.textContent, "343");
	assert.equal(app.bestOutput.dataset.checkedAt, verifiedAt);
	await reply(app.request("GET", "/runner-record.json"), {
		best: 300,
		checkedAt: "2026-11-29T13:00:00.000Z",
	});
	assert.equal(app.bestOutput.textContent, "343");
	assert.equal(app.bestOutput.dataset.checkedAt, verifiedAt);

	scores.start();
	await reply(app.request("POST", "/runs/start"), ticket);
	scores.submit(300);
	await reply(app.request("POST", "/scores"), { best: 300, isRecord: true });
	assert.equal(app.bestOutput.textContent, "343");
	assert.equal(app.bestOutput.dataset.checkedAt, verifiedAt);
	assert.deepEqual(app.records, []);

	scores.start();
	await reply(app.request("POST", "/runs/start"), ticket);
	const winner = scores.submit(350);
	await reply(app.request("POST", "/scores"), { best: 350, isRecord: true });
	assert.equal(app.bestOutput.textContent, "350");
	assert.notEqual(app.bestOutput.dataset.checkedAt, verifiedAt);
	assert.deepEqual(app.records, [winner]);
});

test("a fresh score replaces an empty record, including zero", async (t) => {
	const app = browser(t);
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: null });
	assert.equal(app.bestOutput.textContent, "—");
	scores.start();
	await reply(app.request("POST", "/runs/start"), ticket);
	const first = scores.submit(0);
	await reply(app.request("POST", "/scores"), { best: 0, isRecord: true });
	assert.equal(app.bestOutput.textContent, "0");
	assert.deepEqual(app.records, [first]);
});

test("a short Retry-After moves the timer ahead of a different run's cooldown", async (t) => {
	const app = browser(
		t,
		new Map([[pendingPrefix + firstId, JSON.stringify({ score: 20, ticket: ticket.ticket })]]),
	);
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	await reply(app.request("POST", "/scores"), { error: "scores_unavailable" }, 503);
	scores.start();
	await reply(app.request("POST", "/runs/start"), ticket);
	const second = scores.submit(30);
	await reply(app.request("POST", "/scores"), { error: "rate_limited" }, 429, {
		"Retry-After": "2",
	});
	await app.advance(2000);
	const attempt = app.request("POST", "/scores");
	assert.equal(attempt.body.runId, second);
	await reply(attempt, { best: 269, isRecord: false });
	assert.ok(app.storage.has(pendingPrefix + firstId));
	app.assertNoRequest();
});

test("reports a page-only upload when the score can be saved but the ticket cannot", async (t) => {
	const app = browser(t);
	const { setItem } = localStorage;
	localStorage.setItem = (key, value) => {
		if (key.startsWith(pendingPrefix)) throw new Error("Storage limit");
		setItem(key, value);
	};
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	scores.start();
	await reply(app.request("POST", "/runs/start"), ticket);
	app.navigator.onLine = false;
	const id = scores.submit(343);
	assert.equal(app.storage.get(localPrefix + id), "343");
	assert.match(app.rootStatus.textContent, /需要保留此页面才能补传/);
	app.mount();
	assert.match(app.rootStatus.textContent, /本机保留的最高成绩 343/);
	app.assertNoRequest();
});

test("an adjacent tab can clear the queue and the current tab reads the authoritative best", async (t) => {
	const app = browser(t);
	app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	await app.advance(5000);
	app.event("storage", { key: pendingPrefix + secondId, newValue: null });
	await reply(app.request("GET", "/scores"), { best: 350 });
	assert.equal(app.bestOutput.textContent, "350");
	app.assertNoRequest();
});

test("uses secure random bytes when the UUID convenience API is unavailable", async (t) => {
	const app = browser(t);
	const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
	t.after(() => Object.defineProperty(globalThis, "crypto", original));
	Object.defineProperty(globalThis, "crypto", {
		configurable: true,
		value: { getRandomValues: (array) => array.fill(255) },
	});
	const scores = app.mount();
	await reply(app.request("GET", "/scores"), { best: 269 });
	scores.start();
	const start = app.request("POST", "/runs/start");
	assert.equal(start.body.runId, "ffffffff-ffff-4fff-bfff-ffffffffffff");
	await reply(start, ticket);
	assert.equal(scores.submit(25), start.body.runId);
	await reply(app.request("POST", "/scores"), { best: 269, isRecord: false });
});
