CREATE TABLE `cross_project_plans` (
	`id` text PRIMARY KEY,
	`group_id` text NOT NULL,
	`plan` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `project_groups` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`project_ids` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `cross_project_plans_group` ON `cross_project_plans` (`group_id`,`created_at`);