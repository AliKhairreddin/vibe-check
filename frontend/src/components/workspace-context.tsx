import type { ReviewRange } from './review-dates';
import { sessionStore } from '@/lib/browser-storage';
import { createContext, Fragment, useContext, useState, type ReactNode } from 'react';
import type { ClientSession } from '@/lib/api';

type Workspace = { range: ReviewRange; setRange: (range: ReviewRange) => void; clientId: string; publisherId: string; setClientId: (value: string) => void; setPublisherId: (value: string) => void };
const Context = createContext<Workspace | null>(null);
export function WorkspaceProvider({ session, children }: { session: ClientSession; children: ReactNode }) {
  const [clientId, updateClient] = useState(() => {
    const stored = sessionStore.getItem('vibe-check-selected-client');
    return session.portals.find(p => p.client_id === stored)?.client_id ?? session.portals[0]?.client_id ?? '';
  });
  const [range, setRange] = useState<ReviewRange>('all');
  const [publisherId, updatePublisher] = useState('all');
  function setClientId(value: string) { setRange('all'); updateClient(value); updatePublisher('all'); sessionStore.setItem('vibe-check-selected-client', value); }
  return <Context.Provider value={{ clientId, range, setRange, publisherId, setClientId, setPublisherId: updatePublisher }}><Fragment key={clientId}>{children}</Fragment></Context.Provider>;
}
export function useWorkspace() {
  const context = useContext(Context);
  if (!context) throw new Error('Workspace is unavailable');
  return context;
}
