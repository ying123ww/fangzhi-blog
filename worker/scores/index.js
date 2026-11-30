const BEST_SQL = "SELECT MAX(score) AS best FROM runner_scores";
const INSERT_RUN_SQL = `
	INSERT INTO runner_scores (run_id, score, is_record)
	VALUES (?1, ?2, NOT EXISTS (SELECT 1 FROM runner_scores WHERE score > ?2))
	ON CONFLICT(run_id) DO NOTHING
`;
const MAX_BODY_BYTES = 512;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_ORIGINS = new Set([
	"https://ying123ww.github.io",
	"http://localhost:4321",
	"http://127.0.0.1:4321",
]);

async function readRun(request) {
	if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
		return { error: "expected_json", status: 415 };
	}
	if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
		return { error: "payload_too_large", status: 413 };
	}
	const reader = request.body?.getReader();
	if (!reader) return { error: "invalid_run", status: 400 };
	const bytes = new Uint8Array(MAX_BODY_BYTES);
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			if (size + chunk.value.length > MAX_BODY_BYTES) {
				await reader.cancel();
				return { error: "payload_too_large", status: 413 };
			}
			bytes.set(chunk.value, size);
			size += chunk.value.length;
		}
		const run = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
		if (run && typeof run.runId === "string" && RUN_ID.test(run.runId) &&
			Number.isInteger(run.score) && run.score >= 0 && run.score <= 2147483647) {
			return { runId: run.runId.toLowerCase(), score: run.score };
		}
	} catch {
		return { error: "invalid_run", status: 400 };
	} finally {
		reader.releaseLock();
	}
	return { error: "invalid_run", status: 400 };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const origin = request.headers.get("origin");
		const headers = new Headers({ "Cache-Control": "no-store", Vary: "Origin" });
		const json = (body, status = 200) => Response.json(body, { headers, status });

		if (url.pathname !== "/scores") return json({ error: "not_found" }, 404);
		if (origin) {
			if (origin !== url.origin && !ALLOWED_ORIGINS.has(origin)) {
				return json({ error: "origin_not_allowed" }, 403);
			}
			headers.set("Access-Control-Allow-Origin", origin);
		}
		if (request.method === "OPTIONS") {
			headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
			headers.set("Access-Control-Allow-Headers", "Content-Type");
			headers.set("Access-Control-Max-Age", "3600");
			return new Response(null, { status: 204, headers });
		}
		if (request.method !== "GET" && request.method !== "POST") {
			headers.set("Allow", "GET, POST, OPTIONS");
			return json({ error: "method_not_allowed" }, 405);
		}
		try {
			if (request.method === "GET") {
				const { best } = await env.DB.prepare(BEST_SQL).first();
				return json({ best });
			}
			const run = await readRun(request);
			if (run.error) return json({ error: run.error }, run.status);
			const [, stored, record] = await env.DB.batch([
				env.DB.prepare(INSERT_RUN_SQL).bind(run.runId, run.score),
				env.DB.prepare("SELECT score, is_record FROM runner_scores WHERE run_id = ?").bind(run.runId),
				env.DB.prepare(BEST_SQL),
			]);
			if (stored.results[0].score !== run.score) return json({ error: "run_id_conflict" }, 409);
			return json({ best: record.results[0].best, isRecord: stored.results[0].is_record === 1 });
		} catch {
			return json({ error: "scores_unavailable" }, 503);
		}
	},
};
