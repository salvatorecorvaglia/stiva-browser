import type { Knex } from "knex";

export const auditMigration = {
  up: async (connection: Knex) =>
    connection.schema.createTable("workspace_audit", (table) => {
      table.uuid("id").primary();
      table.string("created_at", 24).notNullable().index();
      table.text("issuer").notNullable();
      table.string("subject").notNullable();
      table.string("operation").notNullable();
      table.string("server_id", 150);
      table.string("bucket");
      table.string("outcome", 24).notNullable();
    }),
  down: async (connection: Knex) => connection.schema.dropTable("workspace_audit"),
};
