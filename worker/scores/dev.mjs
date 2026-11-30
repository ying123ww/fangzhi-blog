import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import worker from "./index.js";

const migrations = ["0001_scores.sql", "0002_record.sql"];

export function createLocalBinding(database) {
	database.exec("PRAGMA busy_timeout = 5000");
	database.exec("BEGIN IMMEDIATE");
	try {
		const { user_version: current } = database.prepare("PRAGMA user_version").get();
		for (let index = current; index < migrations.length; index++) {
			const file = new URL(`./migrations/${migrations[index]}`, import.meta.url);
			database.exec(readFileSync(file, "utf8"));
			database.exec(`PRAGMA user_version = ${index + 1}`);
		}
		database.exec("COMMIT");
	} catch (error) {
		database.exec("ROLLBACK");
		throw error;
	}

	function prepare(sql, values = []) {
		return {
			sql,
			values,
			bind: (...args) => prepare(sql, args),
			first: () => database.prepare(sql).get(...values),
		};
	}
	return {
		prepare,
		batch(statements) {
			database.exec("BEGIN IMMEDIATE");
			try {
				const results = statements.map(({ sql, values }) => ({
					results: database.prepare(sql).all(...values),
				}));
				database.exec("COMMIT");
				return results;
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

if (import.meta.main) {
	const dataDir = new URL("./.data/", import.meta.url);
	mkdirSync(dataDir, { recursive: true });
	const keyFile = new URL("local-signing-key", dataDir);
	try {
		writeFileSync(keyFile, randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 });
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
	}
	const RUNNER_SIGNING_KEY = readFileSync(keyFile, "utf8");
	const database = new DatabaseSync(fileURLToPath(new URL("scores.sqlite", dataDir)));
	const DB = createLocalBinding(database);
	const server = createServer(async (incoming, outgoing) => {
		try {
			const init = { method: incoming.method, headers: incoming.headers };
			if (incoming.method !== "GET" && incoming.method !== "HEAD") {
				init.body = Readable.toWeb(incoming);
				init.duplex = "half";
			}
			const request = new Request(new URL(incoming.url, "http://127.0.0.1:8787"), init);
			const response = await worker.fetch(request, { DB, RUNNER_SIGNING_KEY });
			outgoing.writeHead(response.status, Object.fromEntries(response.headers));
			outgoing.end(Buffer.from(await response.arrayBuffer()));
		} catch {
			outgoing.writeHead(500).end();
		}
	});
	server.on("close", () => database.close());
	server.listen(8787, "127.0.0.1", () => console.log("Scores API on http://127.0.0.1:8787/scores"));
}
