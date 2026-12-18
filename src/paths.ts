import { resolve } from "node:path";

export const PUBLIC_DIR = resolve(import.meta.dirname, "..", "public");
export const CLIENT_JS = resolve(import.meta.dirname, "client.js");
export const PROTOCOL_JS = resolve(import.meta.dirname, "protocol.js");
