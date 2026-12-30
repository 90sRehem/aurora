import type { Database } from "bun:sqlite";
import { Database as Db } from "bun:sqlite";

export const d = Db;
export type Holder = Database;
