'use client';

import { useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { useReplies, useSyncReplies, useUnreadReplyCount } from '@/hooks/queries/use-replies';
import type { ReplySyncSummary } from '@/lib/api';
import { formatRelativeTime } from '@/lib/utils';
import { ReplyDetailSheet } from './ReplyDetailSheet';
import { ReplyClassificationBadge } from './ReplyClassificationBadge';

function describeSync(summary: ReplySyncSummary): string {
  if (summary.errors > 0) return 'Sync failed. Check your Gmail connection in Settings.';
  const parts = [`${summary.repliesFound} new ${summary.repliesFound === 1 ? 'reply' : 'replies'}`];
  if (summary.rejectionsFound) parts.push(`${summary.rejectionsFound} rejected`);
  if (summary.interviewsFound) parts.push(`${summary.interviewsFound} interview`);
  return parts.join(' · ');
}

const RECENT_REPLIES_LIMIT = '5';

export function RepliesSection() {
  const { data: unreadCount } = useUnreadReplyCount();
  const { data: recent, isLoading } = useReplies({ limit: RECENT_REPLIES_LIMIT });
  const [selectedReplyId, setSelectedReplyId] = useState<string | null>(null);
  const sync = useSyncReplies();

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">Replies</CardTitle>
          <div className="flex items-center gap-2">
            <Badge variant={unreadCount?.count ? 'success' : 'secondary'}>
              {unreadCount?.count ?? 0} unread
            </Badge>
            <Button variant="outline" size="sm" onClick={() => sync.mutate()} disabled={sync.isPending}>
              {sync.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="ml-1.5">Sync now</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {(sync.data || sync.isError) && (
            <p className="mb-3 text-xs text-muted-foreground">
              {sync.data ? describeSync(sync.data) : 'Sync failed. Try again in a moment.'}
            </p>
          )}
          {isLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : !recent || recent.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">No replies yet.</p>
          ) : (
            <div className="space-y-2">
              {recent.items.map((reply) => (
                <button
                  key={reply.id}
                  type="button"
                  onClick={() => setSelectedReplyId(reply.id)}
                  className="flex w-full items-start justify-between gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {!reply.isRead && (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-primary" aria-label="Unread" />
                      )}
                      <p className="truncate text-sm font-medium">
                        {reply.jobLead?.companyName ?? reply.senderEmail}
                      </p>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {reply.senderName ?? reply.senderEmail}
                      </span>
                      <ReplyClassificationBadge classification={reply.classification} />
                    </div>
                    <p className="mt-0.5 truncate text-sm text-muted-foreground">
                      {reply.bodyPlainText?.trim() || reply.subject || 'No preview available'}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span className="text-xs text-muted-foreground">
                      {formatRelativeTime(reply.receivedAt)}
                    </span>
                    <span className="text-xs text-primary">View</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {selectedReplyId && (
        <ReplyDetailSheet replyId={selectedReplyId} onClose={() => setSelectedReplyId(null)} />
      )}
    </>
  );
}
