import { CreativeEvidenceImage } from './creative-media';
import type { CreativeText, OfferResult, ReviewEvidenceFrame } from '@/lib/api';

export function LandingPageEvidence({ page, text, frames, clientId, jobId }: {
  page: NonNullable<OfferResult['landing_page']>;
  text?: CreativeText | null;
  frames: ReviewEvidenceFrame[];
  clientId?: string;
  jobId: string;
}) {
  return (
    <section className="grid min-w-0 gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold">Landing page evidence</h2>
        <span className="text-xs text-muted-foreground">Captured {new Date(page.captured_at).toLocaleString()}</span>
      </div>
      <p className="wrap-anywhere text-sm">{page.url}</p>
      {page.destination !== page.url && <p className="wrap-anywhere text-xs text-muted-foreground">Redirected to {page.destination}</p>}
      <p className="text-sm text-muted-foreground">Static page text · {page.images_read} of {page.images_found} images captured · Layout and interactive content excluded</p>
      {(!page.complete || frames.length < page.images_read) && <p className="text-sm text-amber-700 dark:text-amber-300">Some images could not be reviewed or saved. Check the page manually.</p>}
      {frames.length > 0 && <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-3">
        {frames.map((frame, index) => (
          <figure key={frame.filename} className="grid min-w-0 gap-1">
            <CreativeEvidenceImage alt={`Landing page image ${index + 1}`} clientId={clientId} jobId={jobId}
              mediaKind="copy_only" filename={frame.filename} className="h-28 w-full sm:h-40 sm:w-full [&_img]:object-contain" />
            <figcaption className="text-xs text-muted-foreground">Image {index + 1}</figcaption>
          </figure>
        ))}
      </div>}
      {text !== undefined && <details className="min-w-0 border-t pt-3">
        <summary className="cursor-pointer text-sm font-medium">Page text and text in images</summary>
        <p className="mt-3 max-h-80 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-sm leading-6">{text?.ad_copy || 'Saved page text unavailable.'}</p>
        {text?.onscreen_text && <><h3 className="mt-4 text-sm font-medium">Text in images</h3>
          <p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-sm leading-6">{text.onscreen_text}</p></>}
      </details>}
    </section>
  );
}
