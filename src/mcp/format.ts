/**
 * Text formatting shared by every tool. Output is compact plain text for an LLM
 * reader: all times are UTC, minute resolution, and lists say how to page.
 */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `2026-12-15` */
export const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** `18:51` */
export const fmtClock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** `2026-12-15 18:51` */
export const fmtTime = (ms: number) => `${fmtDate(ms)} ${fmtClock(ms)}`;

/** `2026-12-15 Tue`, used as a day header in transcripts. */
export const fmtDay = (ms: number) => `${fmtDate(ms)} ${WEEKDAYS[new Date(ms).getUTCDay()]}`;

/** Distance between `ms` and now: `40s ago`, `5m ago`, `3h ago`, `2d ago`, or `in 12s`. */
export function fmtAgo(ms: number, now = Date.now()): string {
	const distance = Math.abs(now - ms);

	const amount =
		distance < MINUTE
			? `${Math.round(distance / 1000)}s`
			: distance < HOUR
				? `${Math.floor(distance / MINUTE)}m`
				: distance < 2 * DAY
					? `${Math.floor(distance / HOUR)}h`
					: `${Math.floor(distance / DAY)}d`;

	return ms > now ? `in ${amount}` : `${amount} ago`;
}

/** `2026-12-15 18:51 (5m ago)` */
export const fmtTimeAgo = (ms: number, now = Date.now()) => `${fmtTime(ms)} (${fmtAgo(ms, now)})`;

export const fmtCount = (n: number) => n.toLocaleString("en-US");

/** `1 message`, `1,234 messages` */
export const plural = (n: number, noun: string) => `${fmtCount(n)} ${noun}${n === 1 ? "" : "s"}`;

export function fmtBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;

	if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;

	return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export const truncate = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** Collapses a multi-line text into one line of at most `max` characters. */
export const oneLine = (text: string, max: number) =>
	truncate(text.replace(/\s+/g, " ").trim(), max);

/** A piece of output that a condition may have left out: `ready && "text"`. */
type Optional = string | false | null | undefined;

/** True for the pieces that were not left out. An empty string is present: it is a blank line. */
export const isPresent = (part: Optional) => part !== false && part !== null && part !== undefined;

/** Joins the parts of a line that are present and not empty. */
export const fields = (...parts: Optional[]) => parts.filter(Boolean).join(" · ");

/** Joins the lines of an output that are present. */
export const lines = (...parts: Optional[]) => parts.filter(isPresent).join("\n");

/** `1-50 of 120`, for the header of a paged list. */
export function pageRange(offset: number, shown: number, total: number) {
	return shown === 0
		? `0 of ${fmtCount(total)}`
		: `${fmtCount(offset + 1)}-${fmtCount(offset + shown)} of ${fmtCount(total)}`;
}

/** The line that tells the caller how to get the next page, when there is one. */
export function nextPage(offset: number, shown: number, total: number) {
	return offset + shown < total ? `Next page: offset=${offset + shown}` : undefined;
}
