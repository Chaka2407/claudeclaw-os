/**
 * Exfiltration guard: scans outbound text for leaked secrets and credentials.
 *
 * Pure regex/string analysis with zero dependencies. Designed to catch
 * API keys, tokens, and other sensitive values before they leave the agent.
 */

export interface SecretMatch {
  type: string;
  position: number;
  length: number;
  preview: string;
}

// ── Detection patterns ─────────────────────────────────────────────

const PATTERNS: Array<{ type: string; regex: RegExp }> = [
  // Anthropic API keys: sk-ant- followed by 20+ alphanumeric chars
  { type: 'anthropic_key', regex: /sk-ant-[A-Za-z0-9_-]{20,}/g },

  // Generic SK keys: sk- followed by 20+ alphanumeric/dash chars
  // (must not start with sk-ant- to avoid double-matching Anthropic keys).
  // Slugs like "task-management-notes" are filtered out by isWordSlug below.
  { type: 'generic_sk_key', regex: /sk-(?!ant-)[A-Za-z0-9_-]{20,}/g },

  // Slack tokens: xoxb- or xoxp- followed by alphanumeric/dash chars
  { type: 'slack_token', regex: /xox[bp]-[A-Za-z0-9-]+/g },

  // GitHub tokens: ghp_ or gho_ followed by 20+ alphanumeric chars
  { type: 'github_token', regex: /gh[po]_[A-Za-z0-9]{20,}/g },

  // AWS access keys: AKIA followed by exactly 16 alphanumeric chars
  { type: 'aws_key', regex: /AKIA[A-Za-z0-9]{16}/g },

  // Long hex strings: 40+ hex chars that are NOT git commit SHAs.
  // Git SHAs are exactly 40 hex chars typically preceded by "commit "
  // or similar git patterns. We match 41+ unconditionally, and for
  // exactly 40 chars we only match if NOT preceded by a git pattern.
  { type: 'hex_key', regex: /(?<![A-Za-z0-9])[0-9a-fA-F]{41,}(?![A-Za-z0-9])/g },
];

// Git patterns that precede a 40-char hex SHA
const GIT_SHA_PREFIX = /(?:commit |tree |parent |object |[0-9a-f]{40}\.\.)/;

/**
 * True when an `sk-` match is really the middle of a hyphenated word
 * ("task-management-notes-2026"). Requires BOTH a letter before it and a body
 * made only of plain lowercase words or plain numbers. The preceding letter
 * alone is not enough: an escaped newline or URL encoding ("\\nsk-...",
 * "%3Dsk-...") also puts a letter in front of a real key.
 */
function isWordSlug(text: string, index: number, match: string): boolean {
  if (!/[A-Za-z]/.test(text[index - 1] ?? '')) return false;
  return match.slice(3).split(/[-_]/).every((part) => /^(?:[a-z]{0,19}|[0-9]{1,8})$/.test(part));
}

/**
 * Scan text for leaked secrets and credentials.
 *
 * @param text         The text to scan
 * @param protectedValues  Optional array of sensitive env values to check
 *                         (raw, base64-encoded and URL-encoded variants)
 * @returns Array of matches found, empty if clean
 */
export function scanForSecrets(text: string, protectedValues?: string[]): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const seen = new Set<string>(); // dedupe by "position:length"

  // Run each built-in pattern
  for (const { type, regex } of PATTERNS) {
    // Reset lastIndex since we reuse global regexes
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (type === 'generic_sk_key' && isWordSlug(text, m.index, m[0])) continue;
      const key = `${m.index}:${m[0].length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        type,
        position: m.index,
        length: m[0].length,
        preview: m[0].slice(0, 8) + '...',
      });
    }
  }

  // Check for exactly-40-char hex strings that are NOT git SHAs
  const hex40Regex = /(?<![A-Za-z0-9])[0-9a-fA-F]{40}(?![A-Za-z0-9])/g;
  let m40: RegExpExecArray | null;
  while ((m40 = hex40Regex.exec(text)) !== null) {
    // Skip if it's exactly 40 chars (could be a git SHA)
    if (m40[0].length === 40) {
      // Check what precedes this match for git patterns
      const prefix = text.slice(Math.max(0, m40.index - 10), m40.index);
      if (GIT_SHA_PREFIX.test(prefix)) continue;

      const key = `${m40.index}:${m40[0].length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        type: 'hex_key',
        position: m40.index,
        length: m40[0].length,
        preview: m40[0].slice(0, 8) + '...',
      });
    }
  }

  // Check protected env values (raw, base64 and URL-encoded variants)
  if (protectedValues) {
    for (const value of protectedValues) {
      if (value.length <= 8) continue;

      const variants: Array<{ encoded: string; label: string }> = [
        { encoded: value, label: 'raw' },
        { encoded: Buffer.from(value).toString('base64'), label: 'base64' },
        { encoded: encodeURIComponent(value), label: 'url_encoded' },
      ];

      for (const { encoded, label } of variants) {
        // Skip if the encoded form is the same as the original (no special chars)
        // For URL encoding, this means no special chars were encoded
        if (encoded === value && label === 'url_encoded') continue;

        let idx = text.indexOf(encoded);
        while (idx !== -1) {
          const key = `${idx}:${encoded.length}`;
          if (!seen.has(key)) {
            seen.add(key);
            matches.push({
              type: 'env_value',
              position: idx,
              length: encoded.length,
              preview: encoded.slice(0, 8) + '...',
            });
          }
          idx = text.indexOf(encoded, idx + 1);
        }
      }
    }
  }

  // Sort by position for deterministic output
  matches.sort((a, b) => a.position - b.position);
  return matches;
}

/**
 * Replace each matched secret in the text with [REDACTED].
 *
 * Overlapping matches are merged first (a raw env value can overlap a pattern
 * match), then processed from end to start so positions remain valid.
 */
export function redactSecrets(text: string, matches: SecretMatch[]): string {
  if (matches.length === 0) return text;

  const ranges: Array<{ start: number; end: number }> = [];
  for (const m of [...matches].sort((a, b) => a.position - b.position)) {
    const end = m.position + m.length;
    const last = ranges[ranges.length - 1];
    if (last && m.position < last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start: m.position, end });
  }

  // Replace from the end so earlier positions don't shift
  let result = text;
  for (const { start, end } of ranges.reverse()) {
    result = result.slice(0, start) + '[REDACTED]' + result.slice(end);
  }

  return result;
}
