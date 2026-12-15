CREATE TABLE `attachments` (
	`id` integer PRIMARY KEY NOT NULL,
	`message_id` integer NOT NULL,
	`channel_id` integer NOT NULL,
	`filename` text NOT NULL,
	`content_type` text,
	`size` integer NOT NULL,
	`url` text NOT NULL,
	`width` integer,
	`height` integer,
	`description` text,
	`local_path` text,
	`downloaded_at` integer
);
--> statement-breakpoint
CREATE INDEX `attachments_message_idx` ON `attachments` (`message_id`);--> statement-breakpoint
CREATE TABLE `channel_recipients` (
	`channel_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	PRIMARY KEY(`channel_id`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `channel_recipients_user_idx` ON `channel_recipients` (`user_id`);--> statement-breakpoint
CREATE TABLE `channels` (
	`id` integer PRIMARY KEY NOT NULL,
	`guild_id` integer,
	`parent_id` integer,
	`type` integer NOT NULL,
	`name` text,
	`topic` text,
	`position` integer,
	`nsfw` integer DEFAULT false NOT NULL,
	`owner_id` integer,
	`archived` integer,
	`locked` integer,
	`last_message_id` integer,
	`deleted_at` integer,
	`sync_enabled` integer NOT NULL,
	`access` text DEFAULT 'ok' NOT NULL,
	`newest_synced_id` integer,
	`oldest_synced_id` integer,
	`backfill_complete` integer DEFAULT false NOT NULL,
	`head_synced_at` integer,
	`threads_scanned_at` integer
);
--> statement-breakpoint
CREATE INDEX `channels_guild_idx` ON `channels` (`guild_id`);--> statement-breakpoint
CREATE INDEX `channels_parent_idx` ON `channels` (`parent_id`);--> statement-breakpoint
CREATE TABLE `guilds` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`icon` text,
	`is_owner` integer NOT NULL,
	`sync_enabled` integer NOT NULL,
	`left_at` integer,
	`channels_synced_at` integer,
	`roles_synced_at` integer
);
--> statement-breakpoint
CREATE TABLE `message_mentions` (
	`message_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	PRIMARY KEY(`message_id`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `message_mentions_user_idx` ON `message_mentions` (`user_id`,`message_id`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` integer PRIMARY KEY NOT NULL,
	`channel_id` integer NOT NULL,
	`author_id` integer NOT NULL,
	`type` integer NOT NULL,
	`content` text NOT NULL,
	`search_extra` text,
	`edited_at` integer,
	`reference_id` integer,
	`pinned` integer NOT NULL,
	`mention_everyone` integer NOT NULL,
	`flags` integer NOT NULL,
	`attachment_count` integer NOT NULL,
	`embed_count` integer NOT NULL,
	`extra` text,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE INDEX `messages_channel_idx` ON `messages` (`channel_id`,`id`);--> statement-breakpoint
CREATE INDEX `messages_author_idx` ON `messages` (`author_id`,`id`);--> statement-breakpoint
CREATE TABLE `outbox` (
	`id` integer PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`result` text,
	`error` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`completed_at` integer
);
--> statement-breakpoint
CREATE INDEX `outbox_status_idx` ON `outbox` (`status`,`id`);--> statement-breakpoint
CREATE TABLE `reactions` (
	`message_id` integer NOT NULL,
	`emoji` text NOT NULL,
	`count` integer NOT NULL,
	`me` integer NOT NULL,
	PRIMARY KEY(`message_id`, `emoji`)
);
--> statement-breakpoint
CREATE TABLE `roles` (
	`id` integer PRIMARY KEY NOT NULL,
	`guild_id` integer NOT NULL,
	`name` text NOT NULL,
	`color` integer NOT NULL,
	`position` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `roles_guild_idx` ON `roles` (`guild_id`);--> statement-breakpoint
CREATE TABLE `sync_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`account_id` integer NOT NULL,
	`username` text NOT NULL,
	`global_name` text,
	`created_at` integer NOT NULL,
	`heartbeat_at` integer NOT NULL,
	`discovered_at` integer,
	`request_count` integer DEFAULT 0 NOT NULL,
	`rate_limit_count` integer DEFAULT 0 NOT NULL,
	`rate_limited_until` integer,
	`last_error` text,
	`last_error_at` integer,
	`fatal_error` text
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`global_name` text,
	`avatar` text,
	`bot` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL
);
