import { z } from 'zod';
import { MoodleClient } from '../types/moodle.js';

export type RoleProfile = 'student' | 'teacher' | 'admin' | 'all';

export interface ToolExecutionContext {
  client: MoodleClient;
  token?: string;
  userId?: number;
}

export interface McpToolResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition<TParams extends z.ZodType = z.ZodType<any>> {
  name: string;
  description: string;
  profiles: RoleProfile[];
  annotations?: McpToolAnnotations;
  schema: TParams;
  outputSchema?: z.ZodType<Record<string, unknown>>;
  execute: (params: z.infer<TParams>, context: ToolExecutionContext) => Promise<McpToolResult>;
}
