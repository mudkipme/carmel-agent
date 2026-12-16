ALTER TABLE `agents` ADD `generative_ui_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `session_shares` ADD `generative_ui_enabled` integer DEFAULT false NOT NULL;