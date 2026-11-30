CREATE TABLE `scope_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`task_id` text NOT NULL,
	`plan_artifact_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`approval_id` text NOT NULL,
	`paths_json` text NOT NULL,
	`sensitive_paths_json` text NOT NULL,
	`granted_by` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`plan_artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approval_id`) REFERENCES `approvals`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `scope_grants_task` ON `scope_grants` (`task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `scope_grants_approval` ON `scope_grants` (`approval_id`);--> statement-breakpoint
ALTER TABLE `approvals` ADD `scope_request_json` text;--> statement-breakpoint
ALTER TABLE `attempts` ADD `scope_request_json` text;--> statement-breakpoint
ALTER TABLE `attempts` ADD `scope_exceptions_json` text DEFAULT '[]' NOT NULL;