import { Badge } from '@/components/ui/badge';
import type { ReplyClassification } from '@/lib/api';

const BADGES: Record<Exclude<ReplyClassification, 'GENERAL'>, { label: string; variant: 'destructive' | 'success' }> = {
  REJECTION: { label: 'Rejected', variant: 'destructive' },
  INTERVIEW: { label: 'Interview', variant: 'success' },
};

/** Shows what a reply means, as detected from its content. Nothing for ordinary replies. */
export function ReplyClassificationBadge({ classification }: { classification?: ReplyClassification | null }) {
  if (!classification || classification === 'GENERAL') return null;
  const { label, variant } = BADGES[classification];
  return (
    <Badge variant={variant} className="shrink-0">
      {label}
    </Badge>
  );
}
