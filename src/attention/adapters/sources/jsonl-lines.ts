export interface CompleteJsonl {
  lines: string[];
  /** Number of leading lines that are complete records: newline-terminated ones, plus a parseable final line without newline. */
  effective: number;
}

/**
 * Split a JSONL file without treating a half-written tail as a record. A final line that is not
 * newline-terminated is only consumable when it already parses as JSON; otherwise it waits for more bytes.
 */
export function completeJsonlLines(text: string): CompleteJsonl {
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  let effective = Math.max(0, lines.length - 1);
  const tail = lines[lines.length - 1] ?? '';
  if (tail.trim() !== '') {
    try { JSON.parse(tail); effective = lines.length; } catch { /* still being written */ }
  }
  return { lines, effective };
}
