CREATE TABLE `unrecorded_harness_runs` (
	`execution_id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`job_id` text NOT NULL,
	`started_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `harness_accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `unrecorded_harness_runs_job` ON `unrecorded_harness_runs` (`job_id`);