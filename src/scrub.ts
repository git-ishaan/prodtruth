/** SF1: removes personal data and secrets from free text (error titles, span names) before it's cached or shown. */

const RULES: [RegExp, string][] = [
  // Secrets first, so their digits aren't half-replaced by the number rules.
  [/\b(?:eyJ[\w-]{8,}\.){2}[\w-]{8,}\b/g, "[jwt]"],
  [/\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}\b/g, "[secret]"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/g, "[secret]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, "[secret]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[secret]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[secret]"],
  [/\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1$2[secret]"],
  [/\b(token|api[_-]?key|apikey|secret|password|passwd|pwd)(\s*[=:]\s*)["']?[^\s"',;]{4,}/gi, "$1$2[secret]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]"],
  [/\b(?:\d[ -]?){12,18}\d\b/g, "[number]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]"],
  [/\+?\b\d{1,3}[ .-]?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/g, "[phone]"],
  [/\b[0-9a-f]{24,}\b/gi, "[id]"],
  [/\b\d{6,}\b/g, "[number]"],
];

export function scrub(text: string): string {
  let s = text;
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s;
}
