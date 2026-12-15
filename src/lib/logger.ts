/**
 * Minimal structured logger. Always writes to stderr: stdout belongs to the
 * MCP stdio transport and must stay clean.
 */

const LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LEVELS)[number];

type Fields = Record<string, unknown>;

export type Logger = Record<LogLevel, (message: string, fields?: Fields) => void>;

export function createLogger(scope: string, minLevel: LogLevel): Logger {
	const threshold = LEVELS.indexOf(minLevel);

	const write = (level: LogLevel) => (message: string, fields?: Fields) => {
		if (LEVELS.indexOf(level) < threshold) return;

		const line = {
			time: new Date().toISOString(),
			level,
			scope,
			message,
			...fields,
		};

		process.stderr.write(`${JSON.stringify(line)}\n`);
	};

	return {
		debug: write("debug"),
		info: write("info"),
		warn: write("warn"),
		error: write("error"),
	};
}
