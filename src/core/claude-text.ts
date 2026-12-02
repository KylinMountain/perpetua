import { join } from 'node:path';
import { z } from 'zod';
import { configuredTextExecutable, receiptSchema, runModelText, tokens } from './codex-text.js';
import type { Execution } from './domain.js';

export const claudeTextArgs = ['--print', '--bare', '--restricted', '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--max-turns', '1',
  '--permission-mode', 'dontAsk', '--no-chrome', '--no-session-persistence', '--output-format', 'json'];

const response = z.object({
  type: z.literal('result'), subtype: z.literal('success'), is_error: z.literal(false), num_turns: z.literal(1),
  result: z.string(), session_id: z.uuid(),
  usage: z.object({ input_tokens: tokens, output_tokens: tokens, cache_read_input_tokens: tokens.default(0), cache_creation_input_tokens: tokens.default(0) }),
  permission_denials: z.array(z.unknown()).length(0),
});

export function configuredClaudeText(bin: string | undefined, apiKey: string | undefined) {
  const executable = configuredTextExecutable(bin, 'Claude');
  if (!executable) return;
  if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey)) throw new Error('Claude text requires ANTHROPIC_API_KEY');
  return { bin: executable, apiKey };
}

export function claudeTextReceipt(stdout: string, operationId: string) {
  const parsed = response.safeParse(JSON.parse(stdout));
  if (!parsed.success) return;
  const { session_id, result, usage } = parsed.data;
  const receipt = receiptSchema.safeParse({ operationId, sessionId: session_id, value: result.trim(), usage: {
    input_tokens: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
    cached_input_tokens: usage.cache_read_input_tokens, output_tokens: usage.output_tokens,
  } });
  if (receipt.success) return receipt.data;
}

export function runClaudeText(directory: string, config: { bin: string; apiKey: string }, execution: Execution,
  stopping?: AbortSignal, snapshotText?: string) {
  return runModelText(directory, config.bin, execution, {
    kind: 'claudeText', args: claudeTextArgs, parse: claudeTextReceipt,
    env: cwd => ({ HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: cwd, CLAUDE_CONFIG_DIR: join(cwd, '.claude'),
      ANTHROPIC_API_KEY: config.apiKey, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
  }, stopping, snapshotText);
}
