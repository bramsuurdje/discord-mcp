import { expect, test } from "bun:test";
import { parseTimePoint, type TimePoint } from "./time";
import { ToolError } from "./tool";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (iso: string): TimePoint => ({ type: "time", ms: Date.parse(iso) });

const accepted: [input: string, point: TimePoint][] = [
	["1322222222222222222", { type: "message", id: "1322222222222222222" }],
	["2026-12-01", at("2026-12-01T00:00:00Z")],
	["2026-12-01T14:30", at("2026-12-01T14:30:00Z")],
	["2026-12-01 14:30", at("2026-12-01T14:30:00Z")],
	["2026-12-01T14:30:15Z", at("2026-12-01T14:30:15Z")],
	["2026-12-01T14:30:15.250Z", at("2026-12-01T14:30:15Z")],
	["2026-12-01T14:30:00+01:00", at("2026-12-01T13:30:00Z")],
	["30m", at("2026-12-15T11:30:00Z")],
	["12h", at("2026-12-15T00:00:00Z")],
	["7d", at("2026-12-08T12:00:00Z")],
	["2w", at("2026-12-01T12:00:00Z")],
	[" 7d ", at("2026-12-08T12:00:00Z")],
];

test.each(accepted)("reads %p", (input, expected) => {
	expect(parseTimePoint("after", input, NOW)).toEqual(expected);
});

test.each([
	"yesterday",
	"7 days",
	"7y",
	"-7d",
	"1700000000",
	"2026-13-01",
	"2026-02-31",
	"2026-12-01T25:00",
	"12/01/2026",
	"",
])("rejects %p and says what is accepted", (input) => {
	expect(() => parseTimePoint("after", input, NOW)).toThrow(ToolError);
	expect(() => parseTimePoint("after", input, NOW)).toThrow(
		/for `after`.*message id.*ISO 8601.*30m, 12h, 7d/,
	);
});
