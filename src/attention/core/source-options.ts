import type { AttentionOption } from './types.js';

/** Limits for explicit source-provided choices; shared by the generic source adapter and bridge choices. */
export const SOURCE_OPTION_LIMITS = Object.freeze({
  maxOptions: 6,
  idChars: 40,
  labelChars: 120,
  descriptionChars: 300,
});

/** Option ids travel as resolution verbs; keep them printable and URL/CLI friendly. */
export const SOURCE_OPTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/**
 * Normalize source-provided choices. Malformed/duplicate entries are dropped (never coerced into
 * commands); labels/descriptions are collapsed to one line and bounded. An empty result is undefined.
 */
export function normalizeSourceOptions(raw: unknown): AttentionOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: AttentionOption[] = [];
  for (const item of raw) {
    if (out.length >= SOURCE_OPTION_LIMITS.maxOptions) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = cleanText((item as Record<string, unknown>).id, SOURCE_OPTION_LIMITS.idChars + 1);
    if (!id || id.length > SOURCE_OPTION_LIMITS.idChars || !SOURCE_OPTION_ID_PATTERN.test(id) || seen.has(id)) continue;
    const label = cleanText((item as Record<string, unknown>).label, SOURCE_OPTION_LIMITS.labelChars + 1);
    if (!label) continue;
    const description = cleanText((item as Record<string, unknown>).description, SOURCE_OPTION_LIMITS.descriptionChars + 1);
    seen.add(id);
    out.push({
      id,
      label: label.slice(0, SOURCE_OPTION_LIMITS.labelChars),
      ...(description ? { description: description.slice(0, SOURCE_OPTION_LIMITS.descriptionChars) } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}
