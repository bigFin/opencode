import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261207220945_acp_external_wrapper",
  statements: [
    `ALTER TABLE \`session_v2\` ADD \`external_read_only\` integer DEFAULT false NOT NULL;`,
    `ALTER TABLE \`session_v2\` ADD \`external_target\` text;`,
    `CREATE UNIQUE INDEX \`session_v2_external_target_idx\` ON \`session_v2\` (\`external_target\`);`,
  ],
}

export default migration
