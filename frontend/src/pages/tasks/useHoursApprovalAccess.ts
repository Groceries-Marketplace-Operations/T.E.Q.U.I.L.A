import { useQuery } from '@tanstack/react-query';
import { hoursApprovalsApi } from '../../api/hoursApprovals';
import { useAuth } from '../../auth/AuthContext';

export function useHoursApprovalAccess(pollInbox = false) {
  const { account } = useAuth();
  return useQuery({
    queryKey: ['hours-approval-access', account?.id],
    queryFn: () => hoursApprovalsApi.access(),
    enabled: !!account?.id,
    refetchInterval: q => !pollInbox || q.state.data?.canViewAll ? 60_000 : false,
  });
}
