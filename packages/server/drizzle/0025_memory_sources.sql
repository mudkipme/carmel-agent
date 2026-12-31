CREATE TABLE `forgotten_messages` (
	`session_id` text NOT NULL,
	`entry_id` text NOT NULL,
	PRIMARY KEY(`session_id`, `entry_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `home_memories` ADD `sources` text DEFAULT '[]' NOT NULL;