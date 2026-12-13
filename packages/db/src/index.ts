import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "./schema.ts";

export type DevSpaceDb = DrizzleD1Database<typeof schema>;

export function createDb(d1: D1Database): DevSpaceDb {
  return drizzle(d1, { schema });
}

export * from "./schema.ts";
