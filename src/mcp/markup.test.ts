import { expect, test } from "bun:test";
import { roles } from "../db/schema";
import { loadMarkupRenderer } from "./markup";
import { createArchive } from "./test-fixture";

test("renders mentions, emoji and timestamps the way Discord shows them", () => {
	const archive = createArchive();
	const alice = archive.user("alice_dev", { globalName: "Alice" });
	const bob = archive.user("bob");
	const guild = archive.guild("Babel HQ");
	const dev = archive.channel({ guildId: guild, name: "dev" });

	const thread = archive.channel({
		guildId: guild,
		name: "Fix login",
		type: 11,
		parentId: dev,
	});

	const dm = archive.channel({ type: 1, recipients: [alice] });
	archive.db
		.insert(roles)
		.values({
			id: "700000000000000001",
			guildId: guild,
			name: "Admins",
			color: 0,
			position: 1,
		})
		.run();

	const texts = [
		`<@${alice}> and <@!${bob}> meet <@&700000000000000001> in <#${dev}>`,
		`see <#${thread}> or <#${dm}>`,
		"nice <:pepe:700000000000000002> <a:party:700000000000000003>",
		"due <t:1796119200> (<t:1796119200:R>)",
		"unknown <@700000000000000004> <#700000000000000005> <@&700000000000000006>",
		"not markup: <b> a < b > c <t:99999999999999999999> <@abc>",
	];

	const render = loadMarkupRenderer(archive.db, texts);

	expect(texts.map(render)).toEqual([
		"@Alice and @bob meet @Admins in #dev",
		"see #dev › Fix login or @Alice",
		"nice :pepe: :party:",
		"due 2026-12-01T10:00:00Z (2026-12-01T10:00:00Z)",
		"unknown @user 700000000000000004 #channel 700000000000000005 @role 700000000000000006",
		"not markup: <b> a < b > c <t:99999999999999999999> <@abc>",
	]);
});
