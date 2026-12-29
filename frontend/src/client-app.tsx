import { demoBasepath } from '@/lib/demo';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
} from '@tanstack/react-router';

import {
  ClientPortalGate,
  ClientReviewDetailPage,
  ClientReviewsPage,
} from '@/components/client-dashboard';
import {
  ClientBatchPage,
  ClientDashboardPage,
  ClientVerticalPage,
} from '@/components/client-insights';
import { PublishersPage, PublisherUploadsPage, ClientSharedLinksPage, ClientPlanPage } from '@/components/publisher-pages';
import { WorkspaceOffersPage } from '@/components/workspace-offers';
import { WorkspaceSetupPage } from '@/components/workspace-setup';
import { ClientSettingsPage } from '@/components/client-settings';
import { SharedReviewQueue } from '@/components/shared-review-queue';
import { TooltipProvider } from '@/components/ui/tooltip';

const queryClient = new QueryClient();

function ClientLayout() {
  return (
    <ClientPortalGate>
      <Outlet />
    </ClientPortalGate>
  );
}

const rootRoute = createRootRoute({ component: ClientLayout });
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/login' });
  },
});
const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: ClientDashboardPage,
});
const clientRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client',
  component: ClientDashboardPage,
});
const clientReviewsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/reviews',
  component: ClientReviewsPage,
});
const sharedReviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/shared/$token',
  component: SharedReviewQueue,
});
const publisherUploadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/uploads',
  component: PublisherUploadsPage,
});
const clientSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/settings',
  component: ClientSettingsPage,
});
const clientVerticalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/verticals/$verticalId',
  component: ClientVerticalPage,
});
const clientBatchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/$clientId/batches/$batchId',
  component: ClientBatchPage,
});
const clientReviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/client/$clientId/reviews/$jobId',
  component: ClientReviewDetailPage,
});
const legacyKissterraRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/kissterra',
  beforeLoad: () => {
    throw redirect({ to: '/client' });
  },
});
const legacyKissterraReviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/kissterra/reviews/$jobId',
  beforeLoad: ({ params }) => {
    throw redirect({
      to: '/client/$clientId/reviews/$jobId',
      params: { clientId: 'kissterra', jobId: params.jobId },
    });
  },
});

import { ApprovalSettingsPage } from '@/components/automatic-approvals';
const publishersRoute = createRoute({ getParentRoute: () => rootRoute, path: '/client/publishers', component: PublishersPage });
const sharesRoute = createRoute({ getParentRoute: () => rootRoute, path: '/client/shares', component: ClientSharedLinksPage });
const planRoute = createRoute({ getParentRoute: () => rootRoute, path: '/client/plan', component: ClientPlanPage });

const router = createRouter({
  basepath: demoBasepath(),
  routeTree: rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: '/client/setup', beforeLoad: () => { throw redirect({ to: '/client/guidelines' }); } }),
    createRoute({ getParentRoute: () => rootRoute, path: '/client/guidelines', component: WorkspaceSetupPage }),
    createRoute({ getParentRoute: () => rootRoute, path: '/client/approvals', component: ApprovalSettingsPage }),
    createRoute({ getParentRoute: () => rootRoute, path: '/client/offers', component: WorkspaceOffersPage }),
    publishersRoute,
    sharesRoute,
    planRoute,
    indexRoute,
    loginRoute,
    clientRoute,
    clientReviewsRoute,
    sharedReviewRoute,
    publisherUploadsRoute,
    clientSettingsRoute,
    clientVerticalRoute,
    clientBatchRoute,
    clientReviewRoute,
    legacyKissterraRoute,
    legacyKissterraReviewRoute,
  ]),
});

let clientRoot: Root | undefined;

export function mountClientApp(element: HTMLElement) {
  document.title = 'AdChecked';
  clientRoot ??= createRoot(element);
  clientRoot.render(
    <TooltipProvider>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </TooltipProvider>,
  );
}
