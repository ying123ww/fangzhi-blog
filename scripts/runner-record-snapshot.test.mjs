import assert from "node:assert/strict";
import test from "node:test";
import { chooseSnapshot } from "./runner-record-snapshot.mjs";

const now = Date.parse("2026-01-02T12:00:00.000Z");
const verified = { best: 80, checkedAt: new Date(now).toISOString() };
const recent = { best: 80, checkedAt: "2026-01-02T11:45:00.000Z" };
const choose = (overrides) =>
	chooseSnapshot({
		now,
		live: { best: 80 },
		published: { value: recent },
		scheduled: true,
		...overrides,
	});

test("scheduled publication needs a change, a missing or invalid file, or a daily refresh", () => {
	assert.equal(choose({}).publish, false);
	assert.equal(choose({ published: { missing: true } }).publish, true);
	assert.deepEqual(choose({ published: { value: { ...recent, best: 20 } } }), {
		publish: true,
		snapshot: verified,
	});
	assert.equal(
		choose({ published: { value: { ...recent, checkedAt: "2026-01-01T12:00:00.000Z" } } }).publish,
		true,
	);
	assert.equal(choose({ published: {} }).publish, false);
	assert.equal(choose({ live: null }).publish, false);
	for (const invalid of [undefined, null, { ...recent, checkedAt: "invalid date" }]) {
		assert.deepEqual(choose({ published: { value: invalid }, cached: recent }), {
			publish: true,
			snapshot: verified,
		});
		assert.deepEqual(
			choose({ published: { value: invalid }, cached: recent, live: { best: 20 } }),
			{
				publish: false,
				snapshot: recent,
			},
		);
	}
});

test("regular builds keep earlier values and timestamps when a source fails or regresses", () => {
	for (const live of [undefined, {}, { best: -1 }, { best: 20 }, { best: null }]) {
		assert.deepEqual(choose({ live, scheduled: false }), { publish: true, snapshot: recent });
	}
	assert.deepEqual(choose({ live: undefined, published: {}, cached: recent, scheduled: false }), {
		publish: true,
		snapshot: recent,
	});
	assert.deepEqual(choose({ live: undefined, published: {}, scheduled: false }), {
		publish: true,
		snapshot: undefined,
	});
	for (const best of [null, 0]) {
		assert.deepEqual(choose({ live: { best }, published: { missing: true } }), {
			publish: true,
			snapshot: { ...verified, best },
		});
	}
});
