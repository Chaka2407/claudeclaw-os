import { EXFILTRATION_GUARD_ENABLED, PROTECTED_ENV_VARS } from './config.js';
import { readEnvFile } from './env.js';
import { redactSecrets, scanForSecrets } from './exfiltration-guard.js';
import { logger } from './logger.js';

/**
 * Redact leaked secrets from text that is about to leave the agent. Applies the
 * exfiltration guard to paths that don't go through the chat handler, such as
 * scheduled and mission task output.
 */
export function redactOutbound(text: string, source: string): string {
  if (!EXFILTRATION_GUARD_ENABLED) return text;
  // .env values are deliberately not loaded into process.env, so read both.
  const fileValues = readEnvFile(PROTECTED_ENV_VARS);
  const protectedValues = PROTECTED_ENV_VARS
    .flatMap((key) => [process.env[key], fileValues[key]])
    .filter((v): v is string => !!v && v.length > 8);
  const matches = scanForSecrets(text, protectedValues);
  if (matches.length === 0) return text;
  logger.warn(
    { source, matchCount: matches.length, types: matches.map((m) => m.type) },
    'Exfiltration guard: redacted secrets from outbound message',
  );
  return redactSecrets(text, matches);
}
