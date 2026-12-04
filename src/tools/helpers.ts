import type { SessionSnapshot } from "../types.js";

export interface McpTextBlock {
  type: "text";
  text: string;
}

export interface McpImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export type McpContentBlock = McpTextBlock | McpImageBlock;

export interface ToolResponse<T extends Record<string, unknown>> {
  [key: string]: unknown;
  content: McpContentBlock[];
  structuredContent?: T;
  isError?: boolean;
}

export function okToolResult<T extends Record<string, unknown>>(
  payload: T,
  extraBlocks: McpContentBlock[] = [],
): ToolResponse<T> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, ...extraBlocks],
    structuredContent: payload,
  };
}

export function errorToolResult(
  message: string,
  extra?: Record<string, unknown>,
): ToolResponse<Record<string, unknown>> {
  const payload: Record<string, unknown> = {
    ok: false,
    error: message,
    ...(extra ?? {}),
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

export function isGatedStatus(session: SessionSnapshot): boolean {
  return (
    session.status === "needs_login" ||
    session.status === "needs_human_verification" ||
    session.status === "disconnected"
  );
}
