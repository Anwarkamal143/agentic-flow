CREATE TABLE `harness_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`harness_id` text NOT NULL,
	`billing` text,
	`active` integer NOT NULL,
	`created_at` text NOT NULL,
	`version` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `harness_accounts_active` ON `harness_accounts` (`active`) WHERE "active" = 1;--> statement-breakpoint
CREATE TABLE `harness_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`job_id` text NOT NULL,
	`stage_run_id` text,
	`task_id` text,
	`attempt_id` text,
	`stage_id` text NOT NULL,
	`role` text NOT NULL,
	`n` integer NOT NULL,
	`state` text NOT NULL,
	`spool` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`exit_json` text,
	`usage_tag` text DEFAULT 'unknown' NOT NULL,
	`input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`cost_usd` real,
	`cost_tag` text DEFAULT 'unknown' NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `harness_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`stage_run_id`) REFERENCES `stage_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `harness_runs_job` ON `harness_runs` (`job_id`);--> statement-breakpoint
CREATE INDEX `harness_runs_account` ON `harness_runs` (`account_id`);--> statement-breakpoint
CREATE INDEX `harness_runs_state` ON `harness_runs` (`state`);