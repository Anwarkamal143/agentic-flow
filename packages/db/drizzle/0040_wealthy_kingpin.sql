ALTER TABLE `approvals` ADD `secret_commits_json` text;--> statement-breakpoint
ALTER TABLE `secret_scans` ADD `commits_json` text DEFAULT '[]' NOT NULL;