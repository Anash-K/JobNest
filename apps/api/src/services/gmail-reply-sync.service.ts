import { prisma } from '../lib/prisma';
import type { Prisma, GmailAccount, PipelineStatus } from '../generated/prisma/client';
import { gmailService, GMAIL_READONLY_SCOPE } from './gmail.service';
import {
  parseGmailMessage,
  extractEmailAddress,
  extractDisplayName,
  type GmailMessageResource,
  type ParsedGmailMessage,
} from '../utils/gmail-message-parser';
import { classifyReply, type ReplyClassification } from '../utils/reply-classifier';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Outreach with no reply after this long is marked NO_RESPONSE. */
const NO_RESPONSE_WINDOW_MS = 7 * DAY_MS;
/**
 * How long after sending we keep watching for replies. Much longer than the no-response
 * window: rejections routinely arrive weeks later, after the outreach is already NO_RESPONSE
 * or REPLIED, and must still be picked up.
 */
const TRACKING_WINDOW_MS = 60 * DAY_MS;
/** Upper bound on inbox messages inspected by the recovery path, per account per run. */
const RECOVERY_INBOX_LIMIT = 300;
/** Upper bound on stored, unclassified replies processed per run. */
const CLASSIFY_BATCH_LIMIT = 500;
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Statuses that a reply can still change. OFFER and REJECTED are final and never touched. */
const TRACKED_STATUSES: PipelineStatus[] = ['APPLIED', 'REPLIED', 'NO_RESPONSE', 'INTERVIEW'];

/** For each kind of reply: the status it moves outreach to, and the statuses it may move from. */
const STATUS_TRANSITIONS: Record<ReplyClassification, { to: PipelineStatus; from: PipelineStatus[] }> = {
  REJECTION: { to: 'REJECTED', from: ['APPLIED', 'REPLIED', 'NO_RESPONSE', 'INTERVIEW'] },
  INTERVIEW: { to: 'INTERVIEW', from: ['APPLIED', 'REPLIED', 'NO_RESPONSE'] },
  GENERAL: { to: 'REPLIED', from: ['APPLIED', 'NO_RESPONSE'] },
};

/** Personal mailbox providers: sharing one of these domains says nothing about the company. */
const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'yahoo.co.in', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
  'proton.me', 'protonmail.com', 'zoho.com', 'zohomail.com', 'gmx.com', 'yandex.com', 'rediffmail.com',
]);

interface ActiveOutreach {
  emailLogId: string;
  applicationId: string | null;
  jobLeadId: string | null;
  gmailMessageId: string;
  gmailThreadId: string;
  recipientEmail: string;
  companyName: string | null;
  sentAt: Date;
}

/**
 * `strong`: the message is provably part of the conversation (thread, headers, same sender).
 * `weak`: inferred from the company's domain or name — e.g. an ATS rejection in a new thread.
 */
interface OutreachMatch {
  outreach: ActiveOutreach;
  strength: 'strong' | 'weak';
}

interface OutreachIndex {
  byThreadId: Map<string, ActiveOutreach>;
  byMessageId: Map<string, ActiveOutreach>;
  all: ActiveOutreach[];
}

export interface GmailReplySyncSummary {
  accountsChecked: number;
  accountsSynced: number;
  repliesFound: number;
  rejectionsFound: number;
  interviewsFound: number;
  repliesClassified: number;
  noResponseMarked: number;
  errors: number;
  durationMs: number;
}

function emptySummary(): GmailReplySyncSummary {
  return {
    accountsChecked: 0,
    accountsSynced: 0,
    repliesFound: 0,
    rejectionsFound: 0,
    interviewsFound: 0,
    repliesClassified: 0,
    noResponseMarked: 0,
    errors: 0,
    durationMs: 0,
  };
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ts: new Date().toISOString(), ...fields }));
}

function safeErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

/** Duck-typed check matching the convention already used in middleware/error-handler.ts. */
function isPrismaKnownRequestError(err: unknown): err is Prisma.PrismaClientKnownRequestError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: string }).name === 'PrismaClientKnownRequestError' &&
    'code' in err &&
    typeof (err as { code: unknown }).code === 'string'
  );
}

function isUniqueConstraintError(err: unknown): boolean {
  return isPrismaKnownRequestError(err) && err.code === 'P2002';
}

/** Gmail's own auth-class failures — surfaced as needsReconnect, never crash the whole batch. */
function isAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const details = (err as { details?: { code?: string } }).details;
  if (details?.code === 'GMAIL_NOT_CONNECTED') return true;
  return /\b(401|403)\b/.test(err.message);
}

function recordClassification(summary: GmailReplySyncSummary, classification: ReplyClassification): void {
  if (classification === 'REJECTION') summary.rejectionsFound += 1;
  if (classification === 'INTERVIEW') summary.interviewsFound += 1;
}

/**
 * Moves the application and lead to the status the reply implies. Guarded by the allowed
 * "from" statuses, so it never undoes a final state (OFFER, REJECTED) or downgrades
 * INTERVIEW to REPLIED, and re-running it is harmless.
 */
async function applyReplyStatusTransition(
  target: { applicationId: string | null; jobLeadId: string | null },
  classification: ReplyClassification,
): Promise<void> {
  const { to, from } = STATUS_TRANSITIONS[classification];
  if (target.applicationId) {
    await prisma.application.updateMany({
      where: { id: target.applicationId, status: { in: from } },
      data: { status: to },
    });
  }
  if (target.jobLeadId) {
    await prisma.jobLead.updateMany({
      where: { id: target.jobLeadId, pipelineStatus: { in: from } },
      data: { pipelineStatus: to },
    });
  }
}

/**
 * DB-only sweep: flips APPLIED outreach past its 7-day deadline to NO_RESPONSE.
 * Deliberately independent of Gmail connectivity — a disconnected/broken Gmail account must
 * not prevent its stale outreach from expiring on schedule. NO_RESPONSE outreach is still
 * watched for replies until the tracking window closes.
 */
async function sweepNoResponse(userId?: string): Promise<number> {
  const cutoff = new Date(Date.now() - NO_RESPONSE_WINDOW_MS);

  const expired = await prisma.application.findMany({
    where: {
      ...(userId ? { userId } : {}),
      status: 'APPLIED',
      generatedEmail: { emailLog: { status: 'SENT', sentAt: { lt: cutoff } } },
    },
    select: { id: true, jobLeadId: true },
  });

  let marked = 0;
  for (const app of expired) {
    const result = await prisma.application.updateMany({
      where: { id: app.id, status: 'APPLIED' },
      data: { status: 'NO_RESPONSE' },
    });
    if (result.count > 0) {
      marked += result.count;
      await prisma.jobLead.updateMany({
        where: { id: app.jobLeadId, pipelineStatus: 'APPLIED' },
        data: { pipelineStatus: 'NO_RESPONSE' },
      });
    }
  }

  if (marked > 0) log('gmail_outreach_marked_no_response', { count: marked });
  return marked;
}

/**
 * DB-only: classify stored replies that have no classification yet (those saved before
 * classification existed) and apply the status each implies, oldest first so the latest
 * reply decides the final status.
 */
async function classifyPendingReplies(summary: GmailReplySyncSummary, userId?: string): Promise<void> {
  const pending = await prisma.emailReply.findMany({
    where: { classification: null, ...(userId ? { userId } : {}) },
    orderBy: { receivedAt: 'asc' },
    take: CLASSIFY_BATCH_LIMIT,
    select: {
      id: true,
      subject: true,
      bodyPlainText: true,
      bodyHtml: true,
      applicationId: true,
      jobLeadId: true,
    },
  });

  for (const reply of pending) {
    const classification = classifyReply(reply);
    await prisma.emailReply.update({ where: { id: reply.id }, data: { classification } });
    await applyReplyStatusTransition(reply, classification);
    summary.repliesClassified += 1;
    recordClassification(summary, classification);
  }

  if (pending.length > 0) log('gmail_replies_classified', { userId, count: pending.length });
}

function trackedOutreachWhere(cutoff: Date): Prisma.ApplicationWhereInput {
  return {
    status: { in: TRACKED_STATUSES },
    generatedEmail: {
      emailLog: { status: 'SENT', gmailThreadId: { not: null }, sentAt: { gte: cutoff } },
    },
  };
}

/** Flags an account missing gmail.readonly so later runs skip it instead of repeatedly 403ing. */
async function hasReadonlyScope(account: GmailAccount): Promise<boolean> {
  if (account.scopes.includes(GMAIL_READONLY_SCOPE)) return true;
  await prisma.gmailAccount.update({ where: { id: account.id }, data: { needsReconnect: true } });
  log('gmail_sync_auth_failed', { userId: account.userId, reason: 'missing_readonly_scope' });
  return false;
}

/**
 * Accounts with outreach still inside the tracking window, connected, holding the
 * gmail.readonly scope, and not already flagged needsReconnect.
 */
async function findEligibleAccounts(): Promise<GmailAccount[]> {
  const cutoff = new Date(Date.now() - TRACKING_WINDOW_MS);

  const activeUsers = await prisma.application.findMany({
    where: trackedOutreachWhere(cutoff),
    select: { userId: true },
    distinct: ['userId'],
  });

  if (activeUsers.length === 0) return [];

  const accounts = await prisma.gmailAccount.findMany({
    where: { userId: { in: activeUsers.map((u) => u.userId) }, needsReconnect: false },
  });

  const eligible: GmailAccount[] = [];
  for (const account of accounts) {
    if (await hasReadonlyScope(account)) eligible.push(account);
  }
  return eligible;
}

/** The account's tracked outreach, loaded once per sync for in-memory matching. */
async function loadActiveOutreachForUser(userId: string, cutoff: Date): Promise<ActiveOutreach[]> {
  const applications = await prisma.application.findMany({
    where: { userId, ...trackedOutreachWhere(cutoff) },
    select: {
      id: true,
      jobLeadId: true,
      jobLead: { select: { companyName: true } },
      generatedEmail: {
        select: {
          emailLog: {
            select: {
              id: true,
              gmailMessageId: true,
              gmailThreadId: true,
              recipientEmail: true,
              sentAt: true,
            },
          },
        },
      },
    },
  });

  const result: ActiveOutreach[] = [];
  for (const app of applications) {
    const emailLog = app.generatedEmail?.emailLog;
    if (!emailLog?.gmailThreadId || !emailLog.gmailMessageId || !emailLog.sentAt) continue;
    result.push({
      applicationId: app.id,
      jobLeadId: app.jobLeadId,
      emailLogId: emailLog.id,
      gmailMessageId: emailLog.gmailMessageId,
      gmailThreadId: emailLog.gmailThreadId,
      recipientEmail: emailLog.recipientEmail.toLowerCase(),
      companyName: app.jobLead?.companyName ?? null,
      sentAt: emailLog.sentAt,
    });
  }
  return result;
}

async function fetchCurrentHistoryId(accessToken: string): Promise<string | null> {
  const res = await fetch(`${GMAIL_API_BASE}/profile`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { historyId?: string };
  return data.historyId ?? null;
}

/**
 * Recovery path, used for an account's first sync (no historyId yet) and when the history
 * cursor has expired. Inspects (1) every thread of tracked outreach and (2) recent inbox
 * messages since the oldest tracked send, so replies that started a new thread (ATS
 * rejections, recruiters writing fresh) are not missed. Both are bounded.
 */
async function recoverCandidates(accessToken: string, outreach: ActiveOutreach[]): Promise<{ id: string }[]> {
  const ids = new Set<string>();

  const threadIds = [...new Set(outreach.map((o) => o.gmailThreadId))];
  for (const threadId of threadIds) {
    const res = await fetch(`${GMAIL_API_BASE}/threads/${threadId}?format=minimal`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) continue; // thread inaccessible/deleted — skip, don't fail the whole account
    const data = (await res.json()) as { messages?: GmailMessageResource[] };
    for (const message of data.messages ?? []) {
      if (!(message.labelIds ?? []).includes('SENT')) ids.add(message.id);
    }
  }

  const oldestSent = Math.min(...outreach.map((o) => o.sentAt.getTime()));
  const afterEpochSeconds = Math.floor(oldestSent / 1000);
  let pageToken: string | undefined;
  let listed = 0;
  do {
    const params = new URLSearchParams({
      q: `in:inbox -in:sent after:${afterEpochSeconds}`,
      maxResults: '100',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await fetch(`${GMAIL_API_BASE}/messages?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) break;
    const data = (await res.json()) as { messages?: { id: string }[]; nextPageToken?: string };
    for (const message of data.messages ?? []) ids.add(message.id);
    listed += data.messages?.length ?? 0;
    pageToken = data.nextPageToken;
  } while (pageToken && listed < RECOVERY_INBOX_LIMIT);

  return [...ids].map((id) => ({ id }));
}

interface HistoryListResult {
  expired: boolean;
  messages: { id: string }[];
  historyId?: string;
}

/** Normal incremental path — only messages Gmail reports as newly added to INBOX since the cursor. */
async function listHistory(accessToken: string, startHistoryId: string): Promise<HistoryListResult> {
  const ids = new Set<string>();
  let pageToken: string | undefined;
  let historyId: string | undefined;

  do {
    const params = new URLSearchParams({
      startHistoryId,
      historyTypes: 'messageAdded',
      labelId: 'INBOX',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetch(`${GMAIL_API_BASE}/history?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (res.status === 404) {
      return { expired: true, messages: [] };
    }
    if (!res.ok) {
      throw new Error(`Gmail history.list failed with status ${res.status}`);
    }

    const data = (await res.json()) as {
      history?: { messagesAdded?: { message: { id: string; labelIds?: string[] } }[] }[];
      nextPageToken?: string;
      historyId?: string;
    };

    for (const entry of data.history ?? []) {
      for (const added of entry.messagesAdded ?? []) {
        if (!(added.message.labelIds ?? []).includes('SENT')) ids.add(added.message.id);
      }
    }

    historyId = data.historyId ?? historyId;
    pageToken = data.nextPageToken;
  } while (pageToken);

  return { expired: false, messages: [...ids].map((id) => ({ id })), historyId };
}

function emailDomain(email: string | null): string | null {
  const at = email?.lastIndexOf('@') ?? -1;
  return at >= 0 ? email!.slice(at + 1).toLowerCase() : null;
}

/** Strips legal suffixes so "Acme Technologies Pvt. Ltd." also matches "Acme". */
function companyKey(name: string): string | null {
  const key = name
    .toLowerCase()
    .replace(/[.,()]/g, ' ')
    .replace(/\b(inc|llc|ltd|limited|pvt|private|corp|corporation|co|gmbh|plc|technologies|technology|labs|solutions)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return key.length >= 3 ? key : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Accept a set of candidate outreach only if they all belong to one lead (several emails to
 * the same company are fine); returns the most recently sent. Anything else is ambiguous.
 */
function pickUnambiguous(candidates: ActiveOutreach[]): ActiveOutreach | null {
  if (candidates.length === 0) return null;
  const leads = new Set(candidates.map((c) => c.jobLeadId ?? c.emailLogId));
  if (leads.size !== 1) return null;
  return candidates.reduce((latest, c) => (c.sentAt > latest.sentAt ? c : latest));
}

/**
 * Matching priority: threadId -> In-Reply-To -> References -> exact sender (all strong) ->
 * same corporate domain -> company name in subject/preview (weak).
 */
function matchOutreach(meta: ParsedGmailMessage, index: OutreachIndex): OutreachMatch | null {
  const byThread = index.byThreadId.get(meta.threadId);
  if (byThread) return { outreach: byThread, strength: 'strong' };

  for (const ref of [meta.inReplyTo, ...meta.references]) {
    const match = ref ? index.byMessageId.get(ref) : undefined;
    if (match) return { outreach: match, strength: 'strong' };
  }

  // Only outreach sent before this message arrived can be what it answers.
  const receivedAt = meta.receivedAtMs ?? Date.now();
  const eligible = index.all.filter((o) => o.sentAt.getTime() <= receivedAt);

  const senderEmail = extractEmailAddress(meta.from);
  if (senderEmail) {
    const exact = pickUnambiguous(eligible.filter((o) => o.recipientEmail === senderEmail));
    if (exact) return { outreach: exact, strength: 'strong' };

    const domain = emailDomain(senderEmail);
    if (domain && !FREE_MAIL_DOMAINS.has(domain)) {
      const sameDomain = pickUnambiguous(eligible.filter((o) => emailDomain(o.recipientEmail) === domain));
      if (sameDomain) return { outreach: sameDomain, strength: 'weak' };
    }
  }

  const haystack = `${meta.subject ?? ''} ${meta.snippet ?? ''}`.toLowerCase();
  const byName = pickUnambiguous(
    eligible.filter((o) => {
      const key = o.companyName ? companyKey(o.companyName) : null;
      return key !== null && new RegExp(`\\b${escapeRegExp(key)}\\b`).test(haystack);
    }),
  );
  if (byName) return { outreach: byName, strength: 'weak' };

  return null;
}

async function createReplyIdempotent(
  userId: string,
  match: ActiveOutreach,
  full: ParsedGmailMessage,
  classification: ReplyClassification,
): Promise<boolean> {
  const senderEmail = extractEmailAddress(full.from) ?? full.from ?? 'unknown';
  const senderName = extractDisplayName(full.from);
  const recipientEmail = extractEmailAddress(full.to);
  const parsedDate = full.date ? new Date(full.date) : null;
  const receivedAt =
    parsedDate && !Number.isNaN(parsedDate.getTime())
      ? parsedDate
      : full.receivedAtMs
        ? new Date(full.receivedAtMs)
        : new Date();

  try {
    await prisma.emailReply.create({
      data: {
        userId,
        jobLeadId: match.jobLeadId,
        applicationId: match.applicationId,
        emailLogId: match.emailLogId,
        gmailMessageId: full.messageId,
        gmailThreadId: full.threadId,
        senderEmail,
        senderName,
        recipientEmail,
        subject: full.subject,
        bodyHtml: full.bodyHtml,
        bodyPlainText: full.bodyPlainText,
        receivedAt,
        isRead: false,
        classification,
      },
    });
    return true;
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      log('gmail_reply_duplicate', { userId, gmailMessageId: full.messageId });
      return false;
    }
    throw err;
  }
}

/**
 * Two-phase fetch: cheap metadata first for matching, full body only once matched.
 * Returns the reply's classification, or null when the message is not a reply to outreach.
 */
async function processCandidateMessage(
  accessToken: string,
  messageId: string,
  accountEmail: string,
  userId: string,
  index: OutreachIndex,
): Promise<ReplyClassification | null> {
  const alreadyStored = await prisma.emailReply.findUnique({
    where: { gmailMessageId: messageId },
    select: { id: true },
  });
  if (alreadyStored) return null;

  const metaRes = await fetch(
    `${GMAIL_API_BASE}/messages/${messageId}` +
      '?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject' +
      '&metadataHeaders=Date&metadataHeaders=In-Reply-To&metadataHeaders=References',
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!metaRes.ok) return null;

  const meta = parseGmailMessage((await metaRes.json()) as GmailMessageResource);

  if (meta.isFromSentFolder) return null;

  const senderEmail = extractEmailAddress(meta.from);
  if (senderEmail && senderEmail === accountEmail.toLowerCase()) return null;

  const match = matchOutreach(meta, index);
  if (!match) return null;

  const fullRes = await fetch(`${GMAIL_API_BASE}/messages/${messageId}?format=full`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!fullRes.ok) return null;

  const full = parseGmailMessage((await fullRes.json()) as GmailMessageResource);
  const classification = classifyReply(full);

  // A weak match is only trusted when the content itself is decisive: otherwise any
  // newsletter or notification mentioning the company would count as a reply.
  if (match.strength === 'weak' && classification === 'GENERAL') {
    log('gmail_reply_weak_match_ignored', { userId, messageId });
    return null;
  }

  const created = await createReplyIdempotent(userId, match.outreach, full, classification);
  if (!created) return null;

  await applyReplyStatusTransition(match.outreach, classification);
  log('gmail_reply_detected', {
    userId,
    applicationId: match.outreach.applicationId,
    jobLeadId: match.outreach.jobLeadId,
    threadId: full.threadId,
    matchStrength: match.strength,
    classification,
  });
  return classification;
}

async function syncAccount(account: GmailAccount, summary: GmailReplySyncSummary): Promise<void> {
  const cutoff = new Date(Date.now() - TRACKING_WINDOW_MS);
  const activeOutreach = await loadActiveOutreachForUser(account.userId, cutoff);
  if (activeOutreach.length === 0) return;

  const index: OutreachIndex = {
    byThreadId: new Map(activeOutreach.map((o) => [o.gmailThreadId, o])),
    byMessageId: new Map(activeOutreach.map((o) => [o.gmailMessageId, o])),
    all: activeOutreach,
  };

  const accessToken = await gmailService.getValidAccessToken(account.userId);

  let candidates: { id: string }[];
  let newHistoryId: string | null;
  let usedRecovery = false;

  const historyResult = account.historyId ? await listHistory(accessToken, account.historyId) : null;
  if (!historyResult || historyResult.expired) {
    usedRecovery = true;
    // Read the cursor first: anything arriving during recovery is then seen again next run
    // (and deduplicated) rather than missed.
    newHistoryId = await fetchCurrentHistoryId(accessToken);
    candidates = await recoverCandidates(accessToken, activeOutreach);
    log(historyResult ? 'gmail_sync_history_expired_recovery' : 'gmail_sync_history_bootstrap', {
      userId: account.userId,
      threadCount: index.byThreadId.size,
      candidateCount: candidates.length,
    });
  } else {
    candidates = historyResult.messages;
    newHistoryId = historyResult.historyId ?? account.historyId;
  }

  let repliesFound = 0;
  for (const candidate of candidates) {
    const classification = await processCandidateMessage(
      accessToken,
      candidate.id,
      account.email,
      account.userId,
      index,
    );
    if (classification) {
      repliesFound++;
      recordClassification(summary, classification);
    }
  }

  await prisma.gmailAccount.update({
    where: { id: account.id },
    data: { historyId: newHistoryId, lastSyncedAt: new Date() },
  });

  summary.repliesFound += repliesFound;
  summary.accountsSynced += 1;
  log('gmail_reply_sync_account_completed', {
    userId: account.userId,
    activeOutreachCount: activeOutreach.length,
    candidateCount: candidates.length,
    repliesFound,
    usedRecovery,
  });
}

async function syncAccountSafely(account: GmailAccount, summary: GmailReplySyncSummary): Promise<void> {
  try {
    await syncAccount(account, summary);
  } catch (err) {
    summary.errors += 1;
    const authFailure = isAuthError(err);
    if (authFailure) {
      await prisma.gmailAccount.update({
        where: { id: account.id },
        data: { needsReconnect: true },
      });
    }
    log('gmail_sync_auth_failed', {
      userId: account.userId,
      error: safeErrorMessage(err),
      needsReconnect: authFailure,
    });
  }
}

export const gmailReplySyncService = {
  sweepNoResponse,
  findEligibleAccounts,

  /** Scheduled run across every user. */
  async run(): Promise<GmailReplySyncSummary> {
    const start = Date.now();
    log('gmail_reply_sync_started');
    const summary = emptySummary();

    summary.noResponseMarked = await sweepNoResponse();
    await classifyPendingReplies(summary);

    const accounts = await findEligibleAccounts();
    summary.accountsChecked = accounts.length;
    for (const account of accounts) {
      await syncAccountSafely(account, summary);
    }

    summary.durationMs = Date.now() - start;
    log('gmail_reply_sync_completed', summary as unknown as Record<string, unknown>);
    return summary;
  },

  /** On-demand run for one user ("Sync now"), same steps scoped to their data. */
  async runForUser(userId: string): Promise<GmailReplySyncSummary> {
    const start = Date.now();
    const summary = emptySummary();

    summary.noResponseMarked = await sweepNoResponse(userId);
    await classifyPendingReplies(summary, userId);

    const account = await prisma.gmailAccount.findUnique({ where: { userId } });
    if (account && !account.needsReconnect && (await hasReadonlyScope(account))) {
      summary.accountsChecked = 1;
      await syncAccountSafely(account, summary);
    }

    summary.durationMs = Date.now() - start;
    log('gmail_reply_sync_user_completed', { userId, ...summary });
    return summary;
  },
};
