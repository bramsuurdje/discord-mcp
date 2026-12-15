import { type AnyColumn, gt, gte, lt } from "drizzle-orm";
import { msToSnowflake, snowflakeToMs } from "../lib/snowflake";
import { fmtDate, fmtTime } from "./format";
import { ToolError } from "./tool";

/**
 * Time parameters (`before`, `after`, `around`) accept one of three forms:
 *
 *   message id    1322222222222222222
 *   ISO 8601      2026-12-01, 2026-12-01T14:30, 2026-12-01T14:30:00+01:00 (UTC unless an offset is given)
 *   age           30m, 12h, 7d, 2w (that long ago)
 *
 * Message ids embed their send time, so every form becomes a bound on the id
 * and uses the `(channel_id, id)` index.
 */
export type TimePoint =
	{ type: "message"; id: string } | { type: "time"; ms: number };

const MESSAGE_ID = /^\d{15,22}$/;
const AGE = /^(\d+)([mhdw])$/;
const ISO =
	/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

const UNIT_MS = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
} as const;

const isUnit = (unit: string): unit is keyof typeof UNIT_MS => unit in UNIT_MS;

/** Parses a time parameter. `param` is its name, for the error message. */
export function parseTimePoint(
	param: string,
	input: string,
	now = Date.now(),
): TimePoint {
	const value = input.trim();
	if (MESSAGE_ID.test(value)) return { type: "message", id: value };

	const [, amount, unit] = AGE.exec(value) ?? [];
	if (amount && unit && isUnit(unit)) {
		return { type: "time", ms: now - Number(amount) * UNIT_MS[unit] };
	}

	const [, year, month, day, clock, seconds, zone] = ISO.exec(value) ?? [];
	if (year && month && day) {
		const ms = Date.parse(
			`${year}-${month}-${day}T${clock ?? "00:00"}:${seconds ?? "00"}${zone ?? "Z"}`,
		);
		// Date.parse rolls 2026-02-31 over into March instead of rejecting it.
		const calendarDay = new Date(Date.UTC(+year, +month - 1, +day));
		if (!Number.isNaN(ms) && calendarDay.getUTCDate() === +day) {
			return { type: "time", ms };
		}
	}

	throw new ToolError(
		`Cannot read ${JSON.stringify(input)} as a time for \`${param}\`. Use a message id, an ISO 8601 date or datetime (2026-12-01, 2026-12-01T14:30, UTC unless an offset is given), or an age such as 30m, 12h, 7d, 2w.`,
	);
}

/** The first id that can exist at or after the point. */
export const pointId = (point: TimePoint) =>
	point.type === "message" ? point.id : msToSnowflake(point.ms);

/** Condition on a message id column: sent strictly before the point. */
export const sentBefore = (column: AnyColumn, point: TimePoint) =>
	lt(column, pointId(point));

/** Condition on a message id column: after the message, or at or after the time. */
export const sentAfter = (column: AnyColumn, point: TimePoint) =>
	point.type === "message"
		? gt(column, point.id)
		: gte(column, msToSnowflake(point.ms));

/** When a message was sent, from its id: `2026-12-15 18:51`. */
export const sentAt = (messageId: string) => fmtTime(snowflakeToMs(messageId));

/** The day a message was sent, from its id: `2026-12-15`. */
export const sentOn = (messageId: string) => fmtDate(snowflakeToMs(messageId));

/** `2026-12-01 10:00 → 2026-12-15 18:51 UTC` */
export const sentRange = (oldestId: string, newestId: string) =>
	`${sentAt(oldestId)} → ${sentAt(newestId)} UTC`;
