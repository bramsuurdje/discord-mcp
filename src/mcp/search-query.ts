import { ToolError } from "./tool";

/**
 * The search grammar of search_messages, compiled to an FTS5 MATCH expression.
 *
 *   deploy friday        both words (AND is implied)
 *   "deploy on friday"   the exact phrase
 *   deploy*              words starting with "deploy"
 *   friday OR monday     either word; OR binds tighter than the implied AND
 *   -staging             must not contain the word; also -"a phrase"
 *
 * Every term is emitted as a quoted FTS5 string, so nothing the caller types can
 * reach FTS5 as syntax: operators, parentheses, colons and stray quotes are just
 * text. An unclosed quote runs to the end of the query. Terms without a letter
 * or digit (":)", "++") are dropped because the tokenizer indexes none of them,
 * and so are a bare AND and an OR that does not sit between two terms.
 */

export const SEARCH_GRAMMAR =
	'Query grammar: words are ANDed (`deploy friday`); `"exact phrase"`; `prefix*`; `a OR b`; `-excluded` or `-"excluded phrase"`. Matching ignores case and diacritics, and is on whole words unless you use `*`.';

type Token =
	| { type: "or" }
	| { type: "term"; text: string; prefix: boolean; excluded: boolean };

// An optionally excluded "quoted phrase" (the closing quote is optional), or a
// bare word. Neither capture can contain a double quote.
const TOKEN = /(-?)"([^"]*)"?|([^\s"]+)/g;

const SEARCHABLE = /[\p{L}\p{N}]/u;

function tokenize(input: string): Token[] {
	const tokens: Token[] = [];
	for (const [, minus, phrase, word = ""] of input.matchAll(TOKEN)) {
		if (phrase !== undefined) {
			tokens.push({
				type: "term",
				text: phrase,
				prefix: false,
				excluded: minus === "-",
			});
		} else if (word === "OR") {
			tokens.push({ type: "or" });
		} else if (word !== "AND") {
			const excluded = word.startsWith("-");
			const prefix = word.endsWith("*");
			tokens.push({
				type: "term",
				text: word.slice(excluded ? 1 : 0, prefix ? -1 : undefined),
				prefix,
				excluded,
			});
		}
	}
	return tokens.filter(
		(token) => token.type === "or" || SEARCHABLE.test(token.text),
	);
}

/** Compiles a search_messages query into an FTS5 MATCH expression. */
export function compileSearchQuery(input: string): string {
	// Each group is a set of alternatives; groups are ANDed together.
	const groups: string[][] = [];
	const excluded: string[] = [];
	let joinNext = false;

	for (const token of tokenize(input)) {
		if (token.type === "or") {
			joinNext = groups.length > 0;
			continue;
		}
		const term = `"${token.text}"${token.prefix ? "*" : ""}`;
		if (token.excluded) {
			excluded.push(term);
			continue;
		}
		const group = joinNext ? groups.at(-1) : undefined;
		if (group) group.push(term);
		else groups.push([term]);
		joinNext = false;
	}

	if (groups.length === 0) {
		throw new ToolError(
			`The query ${JSON.stringify(input)} has nothing to search for: it needs at least one word or phrase that is not excluded. ${SEARCH_GRAMMAR} Omit \`query\` to browse by filters only.`,
		);
	}

	const required = groups
		.map((group) =>
			group.length > 1 ? `(${group.join(" OR ")})` : group.join(),
		)
		.join(" AND ");
	// NOT binds tighter than AND in FTS5, hence the parentheses.
	return excluded.length > 0
		? [`(${required})`, ...excluded].join(" NOT ")
		: required;
}
