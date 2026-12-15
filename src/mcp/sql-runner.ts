import { openReadonlyClient } from "../db";

/**
 * Child process behind query_sql (see ./tools/sql.ts). It runs one read-only
 * query and prints the result as tab-separated text.
 *
 *   bun sql-runner.ts <dbPath> <maxRows>     the SQL comes in on stdin
 *
 * Exit code 0: stdout is the result. Otherwise stderr is SQLite's error.
 *
 * It is a process rather than a Worker because bun:sqlite cannot interrupt a
 * running statement and `worker.terminate()` does not stop one either: the
 * thread keeps a core busy until the query ends. A process can be killed.
 */

/** Output stops growing here: a result is for reading, not for exporting. */
const MAX_OUTPUT_CHARS = 30_000;
const MAX_CELL_CHARS = 500;

/** What a SQLite column can hold, as bun:sqlite hands it over. */
type SqlValue = string | bigint | number | Uint8Array | null;

function cell(value: SqlValue): string {
	if (value === null) return "NULL";

	if (value instanceof Uint8Array) return `<blob ${value.byteLength} bytes>`;
	// Integers arrive as bigints (safeIntegers) and print in full.
	const text = String(value).replace(/\s+/g, " ");

	return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

const [dbPath = "", maxRows = ""] = Bun.argv.slice(2);
const query = (await Bun.stdin.text()).trim().replace(/;+$/, "");

try {
	const client = openReadonlyClient(dbPath);
	// Wrapping the query caps the rows inside SQLite and makes anything but a
	// SELECT a syntax error: a PRAGMA or an INSERT cannot be a subquery.
	const statement = client.prepare(`SELECT * FROM (\n${query}\n) LIMIT ?`);

	// SQLite compiles the first statement only. If the LIMIT parameter is not
	// part of it, the query closed the wrapper to smuggle in a second statement.
	if (statement.paramsCount !== 1) {
		throw new Error("only one statement is allowed, and it cannot have ? parameters");
	}

	const rows = statement.values(Number(maxRows) + 1);
	const shown = rows.slice(0, Number(maxRows));

	const output = [statement.columnNames.join("\t")];
	let size = 0;

	for (const row of shown) {
		const line = row.map(cell).join("\t");
		size += line.length;

		if (size > MAX_OUTPUT_CHARS) break;
		output.push(line);
	}

	const printed = output.length - 1;

	const note =
		printed < shown.length
			? `${printed} of ${shown.length} rows shown: the output limit was reached. Select fewer columns or rows.`
			: rows.length > shown.length
				? `First ${printed} rows shown, more exist. Add LIMIT and OFFSET to page, aggregate, or raise max_rows.`
				: `${printed} ${printed === 1 ? "row" : "rows"}.`;

	process.stdout.write(`${output.join("\n")}\n(${note})\n`);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
