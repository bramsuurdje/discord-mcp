import { z } from "zod";

/**
 * Parameter schemas shared by the tools, so the same concept has the same name,
 * validation and description everywhere.
 */

const DISCORD_ID = /^\d{15,22}$/;

/** A Discord id. Always a string: ids do not fit in a JSON number. */
export const idParam = (description: string) =>
	z
		.string()
		.regex(DISCORD_ID, "must be a Discord id: a string of 15-22 digits")
		.describe(description);

/** A user id, or `me` for the archived account. */
export const userParam = (description: string) =>
	z
		.string()
		.regex(
			/^(me|\d{15,22})$/,
			'must be a user id (15-22 digits) or "me" for the archived account',
		)
		.describe(`${description} Pass "me" for the archived account itself.`);

/** A point in time, parsed by parseTimePoint in ./time.ts. */
export const timeParam = (description: string) =>
	z
		.string()
		.describe(
			`${description} A message id, an ISO 8601 date or datetime (UTC), or an age such as 30m, 12h, 7d.`,
		);

export const limitParam = (fallback: number, max: number) =>
	z
		.number()
		.int()
		.min(1)
		.max(max)
		.default(fallback)
		.describe(`Maximum number of results (default ${fallback}, max ${max}).`);

export const offsetParam = z
	.number()
	.int()
	.min(0)
	.default(0)
	.describe(
		'Results to skip. Pass the value from the "Next page" line of the previous call.',
	);

export const waitParam = (fallback: number) =>
	z
		.number()
		.int()
		.min(0)
		.max(120)
		.default(fallback)
		.describe(
			`Seconds to wait for the sync daemon to finish before returning (default ${fallback}, max 120). The action keeps running after the wait ends.`,
		);
