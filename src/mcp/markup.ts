import { inArray } from "drizzle-orm";
import type { Db } from "../db";
import { roles } from "../db/schema";
import { channelName, loadChannels, loadUsers, userName } from "./names";

/**
 * Discord stores mentions, custom emoji and timestamps as markup. For reading
 * they are rendered the way the Discord client shows them:
 *
 *   <@id> <@!id>            @display name
 *   <@&id>                  @role name
 *   <#id>                   #channel
 *   <:name:id> <a:name:id>  :name:
 *   <t:unix> <t:unix:R>     ISO 8601 time
 *
 * Ids that are not in the archive stay visible (`@user 123`).
 */

// Capture groups, in order: user id, role id, channel id, emoji name, unix seconds.
const MARKUP =
	/<@!?(\d+)>|<@&(\d+)>|<#(\d+)>|<a?:(\w+):\d+>|<t:(-?\d+)(?::[a-zA-Z])?>/g;

/**
 * Looks up every name referenced by `texts` with one query per kind, and
 * returns a function that renders any of those texts.
 */
export function loadMarkupRenderer(db: Db, texts: string[]) {
	const userIds = new Set<string>();
	const roleIds = new Set<string>();
	const channelIds = new Set<string>();
	for (const text of texts) {
		for (const [, user, role, channel] of text.matchAll(MARKUP)) {
			if (user) userIds.add(user);
			if (role) roleIds.add(role);
			if (channel) channelIds.add(channel);
		}
	}

	const users = loadUsers(db, [...userIds]);
	const channels = loadChannels(db, [...channelIds]);
	const roleNames = new Map(
		db
			.select({ id: roles.id, name: roles.name })
			.from(roles)
			.where(inArray(roles.id, [...roleIds]))
			.all()
			.map((role) => [role.id, role.name]),
	);

	return (text: string) =>
		text.replace(
			MARKUP,
			(
				markup: string,
				user?: string,
				role?: string,
				channel?: string,
				emoji?: string,
				time?: string,
			) => {
				if (user) return `@${userName(users, user)}`;
				if (role) return `@${roleNames.get(role) ?? `role ${role}`}`;
				if (channel) {
					const row = channels.get(channel);
					return row ? channelName(row) : `#channel ${channel}`;
				}
				if (emoji) return `:${emoji}:`;
				const date = new Date(Number(time) * 1000);
				return Number.isNaN(date.getTime())
					? markup
					: date.toISOString().replace(".000Z", "Z");
			},
		);
}

export type MarkupRenderer = ReturnType<typeof loadMarkupRenderer>;
