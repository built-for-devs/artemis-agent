// Shared types for the fake Quiver's tool modules.
import type { z } from "zod";
import type { Workspace } from "./fake-quiver-workspace.ts";

export type Row = Record<string, unknown>;
// Tool handlers take loosely typed arguments, like the MCP layer hands them over.
export type Handler = (args: Record<string, any>) => unknown;

export interface ToolSpec {
  description: string;
  /** Quiver Hosted's argument schema; arguments are validated against it and it is listed as the input schema. */
  input?: z.ZodObject;
  handler: Handler;
}

/** What a tool module needs from the fake server. */
export interface StoreCtx {
  ws: Workspace;
  now(): Date;
  id(prefix: string): string;
  /** Records a write so tests and the eval transcript can see it. */
  write(tool: string, args: Row): void;
}

export class ToolError extends Error {}

export function fail(message: string): never {
  throw new ToolError(message);
}

export function iso(v: unknown): string {
  return typeof v === "string" ? v : v instanceof Date ? v.toISOString() : "";
}

export function contains(hay: unknown, needle: string): boolean {
  return String(hay ?? "").toLowerCase().includes(needle.toLowerCase());
}
