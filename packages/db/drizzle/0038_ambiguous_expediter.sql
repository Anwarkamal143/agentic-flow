CREATE TABLE `secret_scans` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`task_id` text NOT NULL,
	`attempt_id` text,
	`purpose` text NOT NULL,
	`head_sha` text NOT NULL,
	`base_sha` text NOT NULL,
	`remote_base_sha` text,
	`rules_version` text NOT NULL,
	`status` text NOT NULL,
	`matches_json` text NOT NULL,
	`match_count` integer NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `secret_scans_job` ON `secret_scans` (`job_id`);--> statement-breakpoint
CREATE INDEX `secret_scans_attempt` ON `secret_scans` (`attempt_id`);--> statement-breakpoint
ALTER TABLE `repositories` ADD `fetched_base_sha` text;