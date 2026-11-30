import { appendFile, readFile, rm, writeFile } from "node:fs/promises";

const day = 24 * 60 * 60 * 1000;
const output = new URL("../public/runner-record.json", import.meta.url);

function isRecord(value) {
	return (
		value &&
		(value.best === null ||
			(Number.isInteger(value.best) && value.best >= 0 && value.best <= 2147483647))
	);
}

function validSnapshot(value, now) {
	if (!isRecord(value) || typeof value.checkedAt !== "string") return false;
	const time = Date.parse(value.checkedAt);
	return (
		Number.isFinite(time) &&
		time <= now + 60_000 &&
		new Date(time).toISOString() === value.checkedAt
	);
}

async function getJson(url, label) {
	try {
		const result = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
		if (result.status === 404) return { missing: true };
		if (!result.ok) throw new Error(`HTTP ${result.status}`);
		const value = await result.json().catch((error) => {
			if (!(error instanceof SyntaxError)) throw error;
			console.warn(`${label} returned invalid JSON: ${error.message}`);
			return undefined;
		});
		return { value };
	} catch (error) {
		console.warn(`${label} unavailable: ${error.message}`);
		return {};
	}
}

export function chooseSnapshot({ live, published, cached, scheduled, now }) {
	const previous = [published.value, cached]
		.filter((snapshot) => validSnapshot(snapshot, now))
		.sort((a, b) => (b.best ?? -1) - (a.best ?? -1) || b.checkedAt.localeCompare(a.checkedAt))[0];
	// A global maximum can only increase. A stale API reply must not erase a known record.
	if (!isRecord(live) || (live.best ?? -1) < (previous?.best ?? -1)) {
		return { snapshot: previous, publish: !scheduled };
	}
	const verified = { best: live.best, checkedAt: new Date(now).toISOString() };
	if (!scheduled) return { snapshot: verified, publish: true };
	const existing = published.value;
	const publish =
		published.missing === true ||
		("value" in published &&
			(!validSnapshot(existing, now) ||
				existing.best !== verified.best ||
				now - Date.parse(existing.checkedAt) >= day));
	return { snapshot: verified, publish };
}

if (import.meta.main) {
	const base = process.env.PAGES_BASE_URL;
	const api = process.env.PUBLIC_RUNNER_SCORES_URL;
	if (!base || !api) throw new Error("Set PAGES_BASE_URL and PUBLIC_RUNNER_SCORES_URL.");
	const publishedUrl = new URL("runner-record.json", base.replace(/\/?$/, "/"));
	const [live, published, cached] = await Promise.all([
		getJson(api, "Scores API"),
		getJson(publishedUrl, "Published snapshot"),
		readFile(output, "utf8")
			.then(JSON.parse)
			.catch(() => undefined),
	]);
	const { snapshot, publish } = chooseSnapshot({
		live: live.value,
		published,
		cached,
		scheduled: process.env.GITHUB_EVENT_NAME === "schedule",
		now: Date.now(),
	});
	if (publish && snapshot) {
		await writeFile(
			output,
			`${JSON.stringify({ best: snapshot.best, checkedAt: snapshot.checkedAt }, null, "\t")}\n`,
		);
	} else if (publish) {
		await rm(output, { force: true });
		console.warn("No verified score snapshot is available for this build.");
	}
	if (process.env.GITHUB_OUTPUT) {
		await appendFile(
			process.env.GITHUB_OUTPUT,
			`publish=${publish}\nhas_snapshot=${Boolean(snapshot)}\n`,
		);
	}
	console.log(publish ? "Proceeding with the site build." : "No snapshot deployment needed.");
}
