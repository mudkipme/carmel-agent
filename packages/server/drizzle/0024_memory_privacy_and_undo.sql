CREATE TABLE `home_memory_undo` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`after` text NOT NULL,
	`changes` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `home_memory_undo_owner` ON `home_memory_undo` (`user_id`,`agent_id`,`id`);--> statement-breakpoint
ALTER TABLE `home_memories` ADD `about_user` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `home_memory_settings` ADD `cross_session_learn_after` integer;--> statement-breakpoint
UPDATE home_memories SET slot = substr(slot, length('about-user:') + 1)
WHERE slot LIKE 'about-user:%';
