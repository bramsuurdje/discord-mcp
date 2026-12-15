import { defineConfig } from "drizzle-kit";

// Only used by `bun run db:generate`. Migrations are applied at startup by openDb().
export default defineConfig({
	dialect: "sqlite",
	schema: "./src/db/schema.ts",
	out: "./drizzle",
});
