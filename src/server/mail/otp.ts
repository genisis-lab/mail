/**
 * One-time codes offered for copying. A security alert, order confirmation or
 * verification link can contain plenty of numbers without containing a code.
 * Require a label or instruction that actually refers to the number.
 */
const CODE = /(?<![\w.,$£€+/#-])(\d{3}[ -]\d{3}|\d{4,8})(?![\w%/]|[.,:-]\d|\s*-\s*\d)/g;
// Keep "Code:4821", but exclude groups of IPv6 addresses, including compressed ones.
const IPV6 = /(?<![\w:])(?:[a-f\d]{0,4}:){2,}[a-f\d:.]*(?:%[\w.-]+)?/gi;

const LABEL = /\b(?:(?:verification|security|confirmation|one[- ]time|sign[- ]?in|log[- ]?in|2fa|two[- ]factor|authentication|access|reset|your|this)[ -]code|pass[- ]?code|one[- ]time password|otp|pin|bestätigungscode|código(?: de verificación)?|code de vérification)\b/i;
const BEFORE = new RegExp('(?:' + LABEL.source + '|(?:^|\\n)\\s*code\\b)(?:\\s+is)?[\\s:–—-]*$', 'i');
const AFTER = new RegExp('^\\s+is\\s+(?:your\\s+)?(?:[\\w.-]+ ){0,2}' + LABEL.source, 'i');
const ACTION = /^\s+to\s+(?:verify|sign[- ]?in|log[- ]?in|authenticate|reset your password)\b/i;

/** The first 4–8 digit code, subject first, with grouping removed. */
export function findOneTimeCode(subject: string, text: string | null): string | null {
  const expectsCode = LABEL.test(subject);
  for (const part of [subject, (text ?? '').slice(0, 3000)]) {
    const source = part.replace(IPV6, '[address]').replace(/^>.*$/gm, '');
    for (const m of source.matchAll(CODE)) {
      const before = source.slice(Math.max(0, m.index - 100), m.index);
      const after = source.slice(m.index + m[0].length, m.index + m[0].length + 100);
      const digits = m[1].replace(/\D/g, '');
      // A year is only credible immediately after a code label.
      if (BEFORE.test(before)) return digits;
      if (/^(19|20)\d\d$/.test(digits)) continue;
      if (AFTER.test(after)) return digits;
      if (/\b(?:enter|use|type)\s+$/i.test(before) && (expectsCode || ACTION.test(after))) return digits;
      // Some templates put the code on a line by itself and the label in the subject.
      if (expectsCode && /(?:^|\n)\s*$/.test(before) && /^\s*(?:$|\n)/.test(after)) return digits;
    }
  }
  return null;
}
