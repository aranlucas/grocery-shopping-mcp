CREATE TABLE `household_invites` (
	`code` text PRIMARY KEY,
	`household_id` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`max_uses` integer NOT NULL,
	`used_count` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_household_invites_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `household_members` (
	`household_id` text NOT NULL,
	`user_id` text NOT NULL,
	`member_id` text NOT NULL UNIQUE,
	`name` text,
	`role` text NOT NULL,
	`joined_at` text NOT NULL,
	CONSTRAINT `household_members_pk` PRIMARY KEY(`household_id`, `user_id`),
	CONSTRAINT `fk_household_members_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `households` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `shopping_lists` ADD `household_id` text REFERENCES households(id);--> statement-breakpoint
ALTER TABLE `shopping_lists` ADD `status` text DEFAULT 'active' NOT NULL;--> statement-breakpoint
CREATE INDEX `household_invites_household` ON `household_invites` (`household_id`);--> statement-breakpoint
CREATE INDEX `household_members_user` ON `household_members` (`user_id`);--> statement-breakpoint
CREATE INDEX `shopping_lists_household_updated` ON `shopping_lists` (`household_id`,`updated_at`);