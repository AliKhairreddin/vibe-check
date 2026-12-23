import { Lightbulb } from 'lucide-react';

export function ReviewRecommendations({ items }: { items?: string[] }) {
  if (!items?.length) return null;
  return <section className="grid min-w-0 gap-2 rounded-xl border bg-muted/30 p-4 text-sm" aria-label="Optional recommendations">
    <h3 className="flex items-center gap-2 font-semibold"><Lightbulb className="size-4 shrink-0" />Optional recommendations</h3>
    <p className="text-muted-foreground">These suggestions don’t affect the verdict.</p>
    <ul className="grid list-disc gap-1 pl-5 leading-6 wrap-anywhere">
      {items.map((text, index) => <li key={index}>{text}</li>)}
    </ul>
  </section>;
}
