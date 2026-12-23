import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useToast } from '../components/common.tsx';
import { api } from '../lib/api.ts';
import type { ReviewKind } from '../lib/api.ts';

/** Saves a yes/no answer, refreshes every figure it can change, and offers to undo it. */
export function useReviewAnswer() {
  const client = useQueryClient();
  const toast = useToast();
  const refresh = () => client.invalidateQueries();
  const forget = useMutation({
    mutationFn: api.forgetDecision,
    onSuccess: refresh,
    onError: (error) => toast({ message: error.message }),
  });
  const answer = useMutation({
    mutationFn: (input: { kind: ReviewKind; subject: string; verdict: 'yes' | 'no' }) => api.answerReview(input),
    onSuccess: async (decision) => {
      await refresh();
      toast({ message: 'Answer saved. The totals are up to date.', action: { label: 'Undo', run: () => forget.mutate(decision.id) } });
    },
    onError: (error) => toast({ message: error.message }),
  });
  return { answer, forget };
}
