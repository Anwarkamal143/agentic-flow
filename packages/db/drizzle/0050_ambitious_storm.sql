ALTER TABLE `approvals` ADD `restore_id` text;--> statement-breakpoint
ALTER TABLE `restored_jobs` ADD `blocker_json` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `recreated_at` text;