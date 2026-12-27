ALTER TABLE `attachments` ADD `ocr_text` text;--> statement-breakpoint
ALTER TABLE `attachments` ADD `ai_description` text;--> statement-breakpoint
ALTER TABLE `attachments` ADD `image_error` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `image_text` text;--> statement-breakpoint
DROP TRIGGER `messages_fts_insert`;
--> statement-breakpoint
DROP TRIGGER `messages_fts_delete`;
--> statement-breakpoint
DROP TRIGGER `messages_fts_update`;
--> statement-breakpoint
DROP TABLE `messages_fts`;
--> statement-breakpoint
DROP VIEW `messages_view`;
--> statement-breakpoint
-- The index of 0001_search.sql with a third column, `image_text`. An FTS5 table
-- cannot gain a column, so it is dropped, created again and refilled.
--
-- Full-text index over messages. It is an external-content FTS5 table: the text
-- lives in `messages`, and the triggers below keep the index in sync, so writers
-- never touch `messages_fts` directly.
CREATE VIRTUAL TABLE `messages_fts` USING fts5(
	`content`,
	`search_extra`,
	`image_text`,
	content='messages',
	content_rowid='id',
	tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER `messages_fts_insert` AFTER INSERT ON `messages` BEGIN
	INSERT INTO `messages_fts`(`rowid`, `content`, `search_extra`, `image_text`)
	VALUES (new.`id`, new.`content`, new.`search_extra`, new.`image_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_fts_delete` AFTER DELETE ON `messages` BEGIN
	INSERT INTO `messages_fts`(`messages_fts`, `rowid`, `content`, `search_extra`, `image_text`)
	VALUES ('delete', old.`id`, old.`content`, old.`search_extra`, old.`image_text`);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_fts_update` AFTER UPDATE OF `content`, `search_extra`, `image_text` ON `messages`
WHEN old.`content` IS NOT new.`content` OR old.`search_extra` IS NOT new.`search_extra`
	OR old.`image_text` IS NOT new.`image_text`
BEGIN
	INSERT INTO `messages_fts`(`messages_fts`, `rowid`, `content`, `search_extra`, `image_text`)
	VALUES ('delete', old.`id`, old.`content`, old.`search_extra`, old.`image_text`);
	INSERT INTO `messages_fts`(`rowid`, `content`, `search_extra`, `image_text`)
	VALUES (new.`id`, new.`content`, new.`search_extra`, new.`image_text`);
END;
--> statement-breakpoint
INSERT INTO `messages_fts`(`messages_fts`) VALUES ('rebuild');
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
	m.`image_text`,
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
