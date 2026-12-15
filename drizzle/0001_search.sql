-- Full-text index over messages. It is an external-content FTS5 table: the text
-- lives in `messages`, and the triggers below keep the index in sync, so writers
-- never touch `messages_fts` directly.
CREATE VIRTUAL TABLE `messages_fts` USING fts5(
	`content`,
	`search_extra`,
	content='messages',
	content_rowid='id',
	tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER `messages_fts_insert` AFTER INSERT ON `messages` BEGIN
	INSERT INTO `messages_fts`(`rowid`, `content`, `search_extra`)
	VALUES (new.`id`, new.`content`, new.`search_extra`);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_fts_delete` AFTER DELETE ON `messages` BEGIN
	INSERT INTO `messages_fts`(`messages_fts`, `rowid`, `content`, `search_extra`)
	VALUES ('delete', old.`id`, old.`content`, old.`search_extra`);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_fts_update` AFTER UPDATE OF `content`, `search_extra` ON `messages`
WHEN old.`content` IS NOT new.`content` OR old.`search_extra` IS NOT new.`search_extra`
BEGIN
	INSERT INTO `messages_fts`(`messages_fts`, `rowid`, `content`, `search_extra`)
	VALUES ('delete', old.`id`, old.`content`, old.`search_extra`);
	INSERT INTO `messages_fts`(`rowid`, `content`, `search_extra`)
	VALUES (new.`id`, new.`content`, new.`search_extra`);
END;
--> statement-breakpoint
-- Messages joined with their author, channel and guild, with a readable send
-- time. Meant for ad-hoc SQL: the send time is otherwise only encoded in the id.
CREATE VIEW `messages_view` AS
SELECT
	m.`id`,
	strftime('%Y-%m-%dT%H:%M:%SZ', ((m.`id` >> 22) + 1420070400000) / 1000, 'unixepoch') AS `sent_at`,
	m.`channel_id`,
	c.`name` AS `channel`,
	c.`guild_id`,
	g.`name` AS `guild`,
	m.`author_id`,
	coalesce(u.`global_name`, u.`username`) AS `author`,
	u.`username` AS `author_username`,
	m.`content`,
	m.`type`,
	m.`reference_id`,
	m.`pinned`,
	m.`attachment_count`,
	m.`embed_count`,
	m.`edited_at`,
	m.`deleted_at`
FROM `messages` m
LEFT JOIN `users` u ON u.`id` = m.`author_id`
LEFT JOIN `channels` c ON c.`id` = m.`channel_id`
LEFT JOIN `guilds` g ON g.`id` = c.`guild_id`;
