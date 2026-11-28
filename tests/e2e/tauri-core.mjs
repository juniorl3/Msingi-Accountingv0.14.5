import { invokeDatabase } from "./stub-sql.mjs";
export const invoke = (command, args) => invokeDatabase(command, args);
