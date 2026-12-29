import { useQuery } from '@tanstack/react-query';
import { requestJson, type ReviewVertical } from './api';
import { isDemo } from './demo';

export type Destination = {
  categoryId?:string; id:string; name:string; company:string; clientId:string; verticalId:ReviewVertical; enabled:boolean;
};

export function useReviewDestinations() {
  return useQuery({
    queryKey: ['review-destinations'],
    queryFn: () => requestJson<Destination[]>('/api/admin/review-destinations'),
    enabled: !isDemo(), retry:false, staleTime:30_000,
  });
}
