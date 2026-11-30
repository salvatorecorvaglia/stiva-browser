import type { Knex } from "knex";

export const directBucketsMigration = {
  up: async (connection: Knex) =>
    connection.schema.alterTable("s3_servers", (table) => {
      table.text("direct_buckets").nullable();
    }),
  down: async (connection: Knex) =>
    connection.schema.alterTable("s3_servers", (table) => table.dropColumn("direct_buckets")),
};
