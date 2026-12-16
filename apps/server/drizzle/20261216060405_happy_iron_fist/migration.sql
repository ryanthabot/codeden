CREATE TABLE `send_onces` (
	`id` text PRIMARY KEY,
	`record` text NOT NULL,
	`sent_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `send_onces_sent` ON `send_onces` (`sent_at`);