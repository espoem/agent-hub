import { z } from 'zod';
import type { HarnessId, RuntimeId } from './types';

/**
 * Single source of truth for all supported RuntimeId values across orchestration configs and backends.
 */
export const RUNTIME_IDS = [
  'antigravity',
  'claude-code',
  'opencode',
  'pi',
  'copilot',
  'amp',
  'codex',
  'openrouter',
  'local-llm',
  'hub-simulator',
] as const satisfies readonly RuntimeId[];

export const RuntimeIdSchema = z.enum(RUNTIME_IDS);

/**
 * Single source of truth for all supported HarnessId values across HTTP, MCP, A2A, ACP, and plugins.
 */
export const HARNESS_IDS = [
  ...RUNTIME_IDS,
  'mcp',
  'a2a',
  'acp',
  'ui',
] as const satisfies readonly HarnessId[];

export const HarnessIdSchema = z.enum(HARNESS_IDS);

/**
 * Safely extracts a readable error message from any thrown value.
 */
export function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Typed HTTP error handled centrally by Express 5 JSON error middleware.
 */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(statusCode: number, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

/**
 * Explicit error class for .ahub encrypted bundle format or integrity failures
 * (replaces brittle substring matching on localized error messages).
 */
export class BundleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundleValidationError';
  }
}
