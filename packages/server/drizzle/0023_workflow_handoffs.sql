ALTER TABLE `agent_task_runs` ADD `manual` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_task_runs` ADD `notify_platform` text;--> statement-breakpoint
ALTER TABLE `collaborations` ADD `proposal_adopted` integer;--> statement-breakpoint
UPDATE collaborations SET status = 'proposed', proposal_adopted = 0
WHERE kind = 'task' AND status = 'queued' AND waiting = 0
  AND target_issue_id IN (SELECT id FROM issues WHERE status IN ('backlog', 'todo'))
  AND NOT EXISTS (SELECT 1 FROM issue_attempts WHERE issue_id = collaborations.target_issue_id)
  AND user_id = (SELECT owner_user_id FROM agents WHERE id = collaborations.source_agent_id)
  AND user_id = (SELECT owner_user_id FROM agents WHERE id = collaborations.target_agent_id);
--> statement-breakpoint
UPDATE issues SET status = 'proposed'
WHERE id IN (SELECT target_issue_id FROM collaborations WHERE status = 'proposed');
