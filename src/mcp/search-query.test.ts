import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { openDb } from "../db";
import { compileSearchQuery } from "./search-query";
import { ToolError } from "./tool";

test.each([
	// [query, compiled FTS5 expression]
	["deploy", '"deploy"'],
	["deploy friday", '"deploy" AND "friday"'],
	['"deploy on friday"', '"deploy on friday"'],
	["deploy*", '"deploy"*'],
	["friday OR monday", '("friday" OR "monday")'],
	["deploy friday OR monday", '"deploy" AND ("friday" OR "monday")'],
	["a OR b OR c d", '("a" OR "b" OR "c") AND "d"'],
	["deploy -staging", '("deploy") NOT "staging"'],
	[
		'deploy now -"dry run" -test*',
		'("deploy" AND "now") NOT "dry run" NOT "test"*',
	],
	["a OR -b c", '(("a" OR "c")) NOT "b"'],
	// Lowercase operators are ordinary words; the implied AND needs no keyword.
	["cats or dogs", '"cats" AND "or" AND "dogs"'],
	["cats AND dogs", '"cats" AND "dogs"'],
	// An OR without a term on both sides is ignored.
	["OR deploy OR", '"deploy"'],
	// Terms the tokenizer would index nothing for are dropped.
	["deploy :) ++", '"deploy"'],
	["don't C++ foo-bar", '"don\'t" AND "C++" AND "foo-bar"'],
])("compiles %p", (query, expected) => {
	expect(compileSearchQuery(query)).toBe(expected);
});

test.each([
	// [query, compiled FTS5 expression]: nothing typed here may act as FTS5 syntax
	['deploy "unclosed phrase', '"deploy" AND "unclosed phrase"'],
	['say "hi" "', '"say" AND "hi"'],
	['a"b"c', '"a" AND "b" AND "c"'],
	["content:secret", '"content:secret"'],
	["NEAR(a b, 5)", '"NEAR(a" AND "b," AND "5)"'],
	["(a OR b) NOT c", '("(a" OR "b)") AND "NOT" AND "c"'],
	["^start +must {x y}", '"^start" AND "+must" AND "{x" AND "y}"'],
	["x' OR 1=1 --", '("x\'" OR "1=1")'],
	["*", undefined],
	['""', undefined],
	["-only -excluded", undefined],
	["   ", undefined],
])(
	"hostile input %p is searchable text or a clear error",
	(query, expected) => {
		if (expected === undefined) {
			expect(() => compileSearchQuery(query)).toThrow(ToolError);
			return;
		}
		const compiled = compileSearchQuery(query);
		expect(compiled).toBe(expected);

		// SQLite accepts every compiled expression: user text never becomes a syntax error.
		const db = openDb(":memory:", { migrate: true });
		expect(() =>
			db.all(
				sql`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${compiled}`,
			),
		).not.toThrow();
	},
);
