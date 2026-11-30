CREATE TABLE `restored_jobs` (
	`restore_id` text NOT NULL,
	`job_id` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`restore_id`, `job_id`),
	FOREIGN KEY (`restore_id`) REFERENCES `restores`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `restored_jobs_job` ON `restored_jobs` (`job_id`);--> statement-breakpoint
ALTER TABLE `restores` ADD `started_at` text;