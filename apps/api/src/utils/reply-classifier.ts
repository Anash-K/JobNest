import { convert } from 'html-to-text';

/**
 * What an inbound reply means for the outreach it answers.
 * Mirrors the `ReplyClassification` Prisma enum.
 */
export type ReplyClassification = 'REJECTION' | 'INTERVIEW' | 'GENERAL';

/**
 * Phrases that, on their own, signal the application is closed. Matched against the reply's
 * own text only (quoted history stripped), lowercase, whitespace-collapsed.
 */
const REJECTION_PATTERNS: RegExp[] = [
  /\b(not|won't|will not|unable to|decided not to|chosen not to|cannot|can't) (be )?(moving|move|proceeding|proceed|progressing|progress|advancing|advance) (forward )?with (your|you\b|the|this)/,
  /\bnot (be )?(moving|move|going) forward\b/,
  /\bdecided to (move|go|proceed) forward with (other|another|a different|different) (candidate|applicant)/,
  /\b(move|moving|proceed|proceeding|go|going) forward with (other|another|a different|different) (candidate|applicant)s?\b/,
  /\b(pursue|pursuing) other (candidate|applicant)s/,
  /\bregret to (inform|let you know|advise)/,
  /\b(position|role|vacancy|opening) (has|have) (already )?been (filled|closed)/,
  /\b(position|role) is (now )?(filled|closed)\b/,
  /\b(position|role) is no longer (available|open)\b/,
  /\bno longer (being )?(considered|under consideration|in consideration)/,
  /\b(you|your application|your profile) (was|were|has|have) not (been )?(selected|shortlisted|successful)/,
  /\bnot (been )?(selected|shortlisted) (for|to)\b/,
  /\b(your application|you) (was|were) unsuccessful/,
  /\bunsuccessful (on this occasion|this time)/,
  /\bnot (a|the) (right|good|strong) (fit|match)\b/,
  /\b(other|another) candidates? (whose|who|that) (more closely|better|more) (match|fit|align)/,
  /\bmore closely (match|matches|align|aligns) (our|the|with)/,
  /\bkeep your (resume|cv|details|profile|information) on file/,
  /\bwish you (the best|all the best|every success|success|luck) in your (job )?(search|future|career)/,
  /\bwe (will|won't|are) not (be )?(able to )?(offer|extend)/,
  /\bdecided (not to|against) (proceed|move|continue)/,
  /\bnot (in a position|able) to (offer|move forward|proceed)/,
  /\bapplication (status|update).{0,40}\b(rejected|declined|unsuccessful)\b/,
];

/** Phrases that signal a next step with a human: a call, a screen, an interview. */
const INTERVIEW_PATTERNS: RegExp[] = [
  /\b(schedule|set up|book|arrange|line up) (a|an|some|the)? ?(quick |short |brief |initial |phone |video |first )?(call|chat|interview|conversation|meeting|screen|time)/,
  /\binvite you (to|for) (a|an|the)? ?(\w+ )?(interview|call|chat|conversation|round|assessment)/,
  /\b(would|we'd|i'd) (love|like) to (speak|talk|chat|connect|meet) (with you|further|more)/,
  /\b(what is|what's|share|send|let me know|please share) your availability/,
  /\b(are|would) you (be )?(available|free) (for|to|on|this|next|tomorrow)/,
  /\b(next|first|technical|phone|video|initial|hr) (round|interview|screen|step)s?\b/,
  /\bcalendly\.com|\bcal\.com\/|\bgoo\.gl\/calendar|calendar\.app\.google/,
  /\b(take|move) (your application|you) (to|forward to) the next (stage|step|round)/,
  /\bshortlisted\b/,
];

/** Drop everything from the first quoted-history marker on, plus `>`-quoted lines. */
function stripQuotedHistory(text: string): string {
  const markers = [
    /^on .{0,200}wrote:\s*$/im,
    /^-{2,}\s*original message\s*-{2,}/im,
    /^_{5,}\s*$/m,
    /^from:\s.+$/im,
  ];

  let cut = text.length;
  for (const marker of markers) {
    const match = marker.exec(text);
    if (match && match.index < cut) cut = match.index;
  }

  return text
    .slice(0, cut)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n');
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** The reply's own words — preferring plain text, falling back to the HTML body. */
export function extractReplyText(bodyPlainText: string | null, bodyHtml: string | null): string {
  const raw =
    bodyPlainText?.trim() ||
    (bodyHtml ? (convert(bodyHtml, { wordwrap: false }) as string) : '');
  return stripQuotedHistory(raw);
}

/**
 * Classify a reply by its content. Rejection wins over interview: rejection emails
 * routinely mention "interview" ("thank you for interviewing with us...").
 */
export function classifyReply(input: {
  subject: string | null;
  bodyPlainText: string | null;
  bodyHtml: string | null;
}): ReplyClassification {
  const subject = normalize(input.subject ?? '').replace(/^((re|fw|fwd):\s*)+/, '');
  const body = normalize(extractReplyText(input.bodyPlainText, input.bodyHtml));
  const text = `${subject}\n${body}`;

  if (REJECTION_PATTERNS.some((p) => p.test(text))) return 'REJECTION';
  if (INTERVIEW_PATTERNS.some((p) => p.test(text))) return 'INTERVIEW';
  return 'GENERAL';
}
