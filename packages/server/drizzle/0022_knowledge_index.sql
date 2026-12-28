CREATE TABLE `knowledge_documents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`scope` text NOT NULL,
	`source_id` text NOT NULL,
	`path` text NOT NULL,
	`hash` text NOT NULL,
	`stamp` text NOT NULL,
	`embedded_key` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_documents_path` ON `knowledge_documents` (`scope`,`source_id`,`path`);--> statement-breakpoint
CREATE TABLE `knowledge_embedding_config` (
	`id` integer PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text NOT NULL,
	`api_key` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `knowledge_embeddings` (
	`id` integer PRIMARY KEY NOT NULL,
	`document_id` integer NOT NULL,
	`start` integer NOT NULL,
	`end` integer NOT NULL,
	`vector` blob NOT NULL,
	FOREIGN KEY (`document_id`) REFERENCES `knowledge_documents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `knowledge_embeddings_document` ON `knowledge_embeddings` (`document_id`);--> statement-breakpoint
CREATE VIRTUAL TABLE `knowledge_search` USING fts5(title, path, body, content='', contentless_delete=1, tokenize='porter unicode61');
--> statement-breakpoint
CREATE TRIGGER `knowledge_search_delete` AFTER DELETE ON `knowledge_documents` BEGIN
  DELETE FROM knowledge_search WHERE rowid = OLD.id;
END;
--> statement-breakpoint
UPDATE `knowledge_configs` SET `settings` = json_remove(`settings`, '$.acceleration'), `status` = '{"state":"idle","lastUpdatedAt":null,"documents":0,"needsEmbedding":0,"error":null}', `dirty` = 1;
--> statement-breakpoint
-- Memory was indexed locally until now. Sending notes to an endpoint needs a new opt-in.
UPDATE `home_memory_settings` SET `retrieval` = '{"enabled":false}', `index_status` = NULL, `index_dirty` = 1;
