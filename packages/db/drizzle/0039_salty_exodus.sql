DROP INDEX `worktrees_task`;--> statement-breakpoint
CREATE INDEX `worktrees_task` ON `worktrees` (`task_id`);--> statement-breakpoint
ALTER TABLE `approvals` ADD `rebuild_json` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `rebuild_approval_id` text;