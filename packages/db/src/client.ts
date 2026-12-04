import { drizzle } from "drizzle-orm/d1";

export function createDb(d1: D1Database) {
  // Queries pass their tables directly. Supplying the schema here would
  // rebuild unused relational metadata for every new client.
  return drizzle(d1);
}

export type Database = ReturnType<typeof createDb>;
