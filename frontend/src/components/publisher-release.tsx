import { AlertDialog } from '@base-ui/react/alert-dialog';
import { Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ChevronDown, LoaderCircle, Send, X } from 'lucide-react';
import { useState } from 'react';
import { requestJson } from '@/lib/api';
import { selectedControlClassName } from '@/lib/control-styles';
import type { Submission } from '@/lib/workspace-api';
import { MAX_BATCH_ITEMS } from '../../../shared/reviewLimits';
import { RecipientList, useRecipients } from './publisher-email-settings';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Select } from './ui/select';

type Row = Submission & { owner: string; advertiser: string; offer?: string };
const colors = ['green', 'yellow', 'red'] as const;
type Color = (typeof colors)[number];
const labels = { green: 'Green', yellow: 'Yellow', red: 'Red' };
const dots = { green: 'bg-emerald-500', yellow: 'bg-amber-400', red: 'bg-red-500' };
type Ready = Row & { result: Color; releaseVersion: number; vertical: string; offer: string };
type Receipt = {
  released: string[];
  skipped: string[];
  partial?: boolean;
  emails?: { client_id: string; status: string }[];
};

function eligible(row: Row): row is Ready {
  return (
    row.status === 'complete' &&
    !row.released &&
    !!row.result &&
    colors.includes(row.result) &&
    row.releaseVersion != null &&
    !!row.vertical &&
    !!row.offer
  );
}
function creative(row: Row) {
  // Repeated filenames are common. Never use them to match separate submissions.
  return row.submissionSet && row.creativeIndex != null ? row.submissionSet + '/' + row.creativeIndex : row.jobId;
}
function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return [...groups.entries()];
}

export function PublisherRelease({ rows, disabled }: { rows: Row[]; disabled: boolean }) {
  const [preview, setPreview] = useState<Row[] | null>(null);
  return (
    <>
      <Button
        size="sm"
        className="max-sm:h-9"
        disabled={disabled || !rows.some(eligible)}
        onClick={() => setPreview(rows)}
      >
        <Send />
        Release results
      </Button>
      {preview && <ReleasePreview rows={preview} close={() => setPreview(null)} />}
    </>
  );
}

function ReleasePreview({ rows, close }: { rows: Row[]; close: () => void }) {
  // A snapshot keeps late arrivals and polling updates out of the confirmed list.
  const cache = useQueryClient();
  const uploads = groupBy(
    rows.filter((row) => row.submissionSet),
    (row) => row.submissionSet!,
  );
  const [scope, setScope] = useState(uploads[0]?.[0] ?? 'all');
  const [byCreative, setByCreative] = useState(false);
  const [included, setIncluded] = useState<Color[]>(['green']);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [blocked, setBlocked] = useState(new Set<string>());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [progress, setProgress] = useState(0);
  const scoped = scope === 'all' ? rows : rows.filter((row) => row.submissionSet === scope);
  const ready = scoped.filter(eligible);
  const visible = ready.filter((row) => included.includes(row.result));
  const chosen = (row: Ready) =>
    !excluded.has(row.jobId) &&
    !blocked.has('advertiser/' + row.owner) &&
    !blocked.has('creative/' + creative(row));
  const selected = visible.filter(chosen);
  const recipients = new Set(selected.map((row) => row.owner)).size;
  const [emailTab, setEmailTab] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const mail = useRecipients(
    groupBy(rows.filter(eligible), (row) => row.owner).map(([client_id, list]) => ({
      client_id,
      advertiser: list[0].advertiser,
    })),
  );
  const counts = new Map(groupBy(selected, (row) => row.owner).map(([id, list]) => [id, list.length] as const));
  const contacts = mail.entries.filter((e) => counts.has(e.id));
  const enabledCount = contacts.filter((e) => e.enabled).length;
  const loading = contacts.some((e) => !e.saved && !e.error);
  const invalid = contacts.some((e) => e.problem);
  const byColor = (list: Ready[], color: Color) => list.filter((row) => row.result === color).length;
  const groups = groupBy(visible, (row) => (byCreative ? creative(row) : row.owner));
  const waiting = scoped.filter((row) => !['complete', 'failed'].includes(row.status)).length;
  const uploadOptions = uploads.map(([value, items], index) => {
    const count = new Set(items.map(creative)).size;
    const when = new Date(items[0].createdAt).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    return {
      value,
      label:
        (index === 0 ? 'Latest upload' : 'Upload') +
        ' · ' +
        when +
        ' · ' +
        count +
        (count === 1 ? ' item' : ' items'),
    };
  });
  const change = (items: Ready[], checked: boolean) =>
    setExcluded((previous) => {
      const next = new Set(previous);
      for (const item of items) {
        if (checked) next.delete(item.jobId);
        else next.add(item.jobId);
      }
      return next;
    });

  // Excluding a whole advertiser persists even when selecting a file for
  // everyone else. Keep individual exceptions when a group is toggled off/on.
  const groupKey = (row: Ready, files: boolean) =>
    files ? 'creative/' + creative(row) : 'advertiser/' + row.owner;
  function toggleGroup(group: string, list: Ready[], checked: boolean) {
    setBlocked((previous) => {
      const next = new Set(previous);
      if (checked) next.delete(group);
      else next.add(group);
      return next;
    });
    if (checked && !blocked.has(group)) change(list, true);
  }
  function toggleAll() {
    if (selected.length === visible.length) change(visible, false);
    else {
      setBlocked(new Set());
      change(visible, true);
    }
  }

  const release = useMutation({
    retry: false,
    mutationFn: async (approved: Ready[]) => {
      setSettingsError('');
      let emails;
      try {
        emails = await mail.save([...counts.keys()]);
      } catch (error) {
        setEmailTab(true);
        setSettingsError(error instanceof Error ? error.message : 'Unable to save recipients.');
        return;
      }
      const saved: Receipt = { released: [], skipped: [] };
      const chunkSize = emails.length ? approved.length : MAX_BATCH_ITEMS;
      for (let start = 0; start < approved.length; start += chunkSize) {
        const chunk = approved.slice(start, start + chunkSize);
        const items = chunk.map((row) => ({
          client_id: row.owner,
          job_id: row.jobId,
          vertical: row.vertical,
          version: row.releaseVersion,
          result: row.result,
        }));
        const response = await requestJson<Receipt>(
          '/api/client/' + encodeURIComponent(items[0].client_id) + '/reviews/release-results',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items, confirmed: true, ...(emails.length ? { emails } : {}) }),
          },
        );
        saved.released.push(...response.released);
        saved.skipped.push(...response.skipped);
        saved.emails = response.emails;
        saved.partial = response.partial;
        setProgress(saved.released.length);
      }
      return saved;
    },
    onSettled: () => {
      void cache.invalidateQueries({ queryKey: ['submissions'] });
      void cache.invalidateQueries({ queryKey: ['client'] });
      void cache.invalidateQueries({ queryKey: ['release-selection'] });
      void cache.invalidateQueries({ queryKey: ['shares'] });
    },
  });
  const busy = release.isPending;
  const done = !!release.data || !!release.error;

  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px]" />
        <AlertDialog.Viewport className="fixed inset-0 z-50 grid place-items-center p-3 sm:p-6">
          <AlertDialog.Popup className="flex max-h-[calc(100dvh-2rem)] w-full min-w-0 max-w-2xl flex-col overflow-hidden [@media(max-height:520px)]:overflow-y-auto rounded-2xl bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/10">
            <div className="flex items-start justify-between gap-3 px-4 pt-4 sm:px-6 sm:pt-5">
              <div>
                <AlertDialog.Title className="text-xl font-semibold tracking-tight">
                  {done ? (release.error ? 'Check release status' : 'Release summary') : 'Release results'}
                </AlertDialog.Title>
                <AlertDialog.Description className="mt-1 text-sm leading-5 text-muted-foreground">
                  {done
                    ? 'Each advertiser sees only their own released reviews.'
                    : enabledCount
                      ? 'Each email shares one advertiser’s new results. Anyone with the link can view them for 30 days without signing in. Releases are permanent.'
                      : 'Each advertiser will receive only their own selected results. This cannot be undone.'}
                </AlertDialog.Description>
              </div>
              <Button variant="ghost" size="icon-sm" aria-label="Close" disabled={busy} onClick={close}>
                <X />
              </Button>
            </div>
            {done ? (
              <div className="grid gap-3 overflow-y-auto p-4 sm:px-6">
                {release.error ? (
                  <p role="alert" className="text-sm text-destructive">
                    {progress} releases confirmed. {release.error.message} Check submissions before retrying.
                    {enabledCount > 0 && ' Check with the advertisers before resending email.'}
                  </p>
                ) : (
                  <>
                    <p role="status" className="flex items-center gap-2 text-sm font-medium">
                      <CheckCircle2 className="size-4 text-emerald-600" />
                      {release.data?.released.length} of {selected.length} reviews released.
                    </p>
                    {groupBy(selected, (row) => row.owner).map(([id, list]) => {
                      const count = list.filter((row) => release.data?.released.includes(row.jobId)).length;
                      const enabled = contacts.find((e) => e.id === id)?.enabled;
                      const status = release.data?.emails?.find((e) => e.client_id === id)?.status;
                      const notice = !enabled
                        ? 'Email off'
                        : !count
                          ? 'No new results'
                          : status === 'sent'
                            ? 'Email sent'
                            : status === 'not_sent'
                              ? 'Email not sent'
                              : 'Email unconfirmed';
                      return (
                        <div
                          className="flex items-center justify-between gap-3 rounded-xl border p-3 text-sm"
                          key={id}
                        >
                          <div>
                            <p className="font-medium wrap-anywhere">{list[0].advertiser}</p>
                            <p className="text-xs text-muted-foreground">{count} released</p>
                          </div>
                          <span
                            className={
                              'shrink-0 text-xs font-medium ' +
                              (!enabled || !count
                                ? 'text-muted-foreground'
                                : status === 'sent'
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-destructive')
                            }
                          >
                            {notice}
                          </span>
                        </div>
                      );
                    })}
                    {release.data?.emails?.some((e) => !['sent', 'not_sent'].includes(e.status)) && (
                      <p role="alert" className="text-sm">
                        Delivery could not be confirmed. Check with the advertiser before resending.
                      </p>
                    )}
                    {release.data?.emails?.some((e) => e.status !== 'not_sent') && (
                      <p className="text-sm text-muted-foreground">
                        Links expire in 30 days. Revoke them anytime in{' '}
                        <Link
                          to="/client/shares"
                          className="font-medium text-foreground underline underline-offset-4"
                        >
                          Shared links
                        </Link>
                        .
                      </p>
                    )}
                    {release.data?.partial && (
                      <p role="alert" className="text-sm text-destructive">
                        Release interrupted. Check submissions for the remaining results.
                      </p>
                    )}
                    {!!release.data?.skipped.length && (
                      <p className="text-sm text-muted-foreground">
                        {release.data.skipped.length} skipped because they changed, were already released or
                        became unavailable. Check submissions before trying again.
                      </p>
                    )}
                  </>
                )}
                <Button className="justify-self-end" onClick={close}>
                  Done
                </Button>
              </div>
            ) : (
              <>
                <fieldset disabled={busy} className="grid min-w-0 gap-3 border-b px-4 py-3 sm:px-6 sm:py-4">
                  <Select
                    aria-label="Results to include"
                    disabled={busy}
                    value={scope}
                    className="w-full"
                    options={[...uploadOptions, { value: 'all', label: 'All loaded publisher uploads' }]}
                    onValueChange={(value) => {
                      setScope(value);
                      setIncluded(['green']);
                      setExpanded({});
                    }}
                  />
                  <div className="grid grid-cols-3 gap-2">
                    {colors.map((color) => {
                      const count = byColor(ready, color);
                      const active = count > 0 && included.includes(color);
                      return (
                        <button
                          key={color}
                          type="button"
                          aria-pressed={active}
                          disabled={!count}
                          aria-label={labels[color] + ' results (' + count + ')'}
                          className={`flex min-h-11 items-center justify-center gap-1.5 rounded-lg border px-1 text-sm font-medium disabled:opacity-50 ${active ? selectedControlClassName : 'text-muted-foreground'}`}
                          onClick={() =>
                            setIncluded(active ? included.filter((c) => c !== color) : [...included, color])
                          }
                        >
                          <span className={`size-2 rounded-full ${dots[color]}`} />
                          {labels[color]} <span className="tabular-nums">{count}</span>
                          {active && <CheckCircle2 className="size-4 max-sm:hidden" />}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex gap-1 rounded-lg bg-muted/70 p-1 max-sm:w-full max-sm:justify-between">
                      {[false, true].map((files) => (
                        <Button
                          key={String(files)}
                          className="max-sm:flex-1 max-sm:px-1"
                          variant={!emailTab && byCreative === files ? 'selected' : 'ghost'}
                          size="sm"
                          aria-pressed={!emailTab && byCreative === files}
                          onClick={() => {
                            setEmailTab(false);
                            setByCreative(files);
                          }}
                        >
                          {files ? 'By creative' : 'By advertiser'}
                        </Button>
                      ))}
                      <Button
                        size="sm"
                        variant={emailTab ? 'selected' : 'ghost'}
                        aria-pressed={emailTab}
                        className="max-sm:flex-1 max-sm:px-1"
                        onClick={() => setEmailTab(true)}
                      >
                        Emails{enabledCount ? ' · ' + enabledCount : ''}
                      </Button>
                    </div>
                    {!emailTab && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="max-sm:hidden"
                        disabled={!visible.length}
                        onClick={toggleAll}
                      >
                        {selected.length && selected.length === visible.length ? 'Clear all' : 'Select all'}
                      </Button>
                    )}
                  </div>
                </fieldset>
                <div
                  key={scope + byCreative + emailTab}
                  className="min-h-0 flex-1 overflow-y-auto overscroll-contain [@media(max-height:520px)]:shrink-0 [@media(max-height:520px)]:flex-none [@media(max-height:520px)]:overflow-visible px-4 py-3 sm:px-6"
                >
                  {emailTab ? (
                    contacts.length ? (
                      <RecipientList entries={contacts} busy={busy} counts={counts} />
                    ) : (
                      <p className="py-4 text-center text-sm text-muted-foreground">
                        Select reviews to choose who gets an email.
                      </p>
                    )
                  ) : (
                    <>
                      {waiting > 0 && (
                        <p className="mb-2 text-xs text-muted-foreground">
                          {waiting} still processing when opened. Reopen to include new results.
                        </p>
                      )}
                      {!groups.length && (
                        <p className="py-6 text-center text-sm text-muted-foreground">
                          {ready.length
                            ? 'Choose a result color to include.'
                            : 'No private results are ready for this upload.'}
                        </p>
                      )}
                      <div className="grid min-w-0 gap-2">
                        {groups.map(([key, list]) => {
                          const first = list[0];
                          const contact = !byCreative && contacts.find((e) => e.id === first.owner);
                          const name = byCreative ? first.fileName : first.advertiser;
                          const group = groupKey(first, byCreative);
                          const inOtherView = (row: Ready) => blocked.has(groupKey(row, !byCreative));
                          const available = list.filter((row) => !inOtherView(row));
                          const number = list.filter(chosen).length;
                          const isOpen = expanded[group] ?? visible.length <= 8;
                          const detail = [
                            ...new Set(
                              list.filter(chosen).map((row) => (byCreative ? row.advertiser : row.offer)),
                            ),
                          ];
                          return (
                            <div className="min-w-0 rounded-xl border" key={key}>
                              <div className="flex items-center gap-2 px-3">
                                <Checkbox
                                  aria-label={'Include ' + name}
                                  disabled={busy || !available.length}
                                  checked={number > 0 && number === available.length}
                                  indeterminate={number > 0 && number < available.length}
                                  onChange={(e) => toggleGroup(group, available, e.target.checked)}
                                />
                                <button
                                  type="button"
                                  aria-expanded={isOpen}
                                  disabled={busy}
                                  className="flex min-h-14 min-w-0 flex-1 items-center justify-between gap-2 py-2 text-left"
                                  onClick={() => setExpanded({ ...expanded, [group]: !isOpen })}
                                >
                                  <span className="grid min-w-0 gap-0.5">
                                    <span className="wrap-anywhere text-sm font-semibold">
                                      {byCreative && first.creativeIndex != null
                                        ? `${first.creativeIndex + 1}. `
                                        : ''}
                                      {name}
                                    </span>
                                    <span className="wrap-anywhere text-xs text-muted-foreground">
                                      {detail.join(', ') || 'None selected'}
                                    </span>
                                    {contact && (
                                      <span className="wrap-anywhere text-xs text-muted-foreground">
                                        {contact.error || (contact.saved && !contact.saved.sending_enabled)
                                          ? 'Email unavailable'
                                          : !contact.saved
                                            ? 'Loading recipients…'
                                            : contact.enabled
                                              ? 'Email to ' +
                                                (contact.value?.to || 'recipient needed') +
                                                (contact.value?.cc ? ' · CC ' + contact.value.cc : '')
                                              : 'Email off'}
                                      </span>
                                    )}
                                  </span>
                                  <span className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
                                    {number} of {list.length}
                                    <ChevronDown className={`size-4 ${isOpen ? 'rotate-180' : ''}`} />
                                  </span>
                                </button>
                              </div>
                              {isOpen && (
                                <div className="max-h-60 overflow-y-auto border-t bg-muted/20">
                                  {list.map((row) => (
                                    <label
                                      key={row.jobId}
                                      className="flex min-h-12 cursor-pointer items-center gap-2 border-b px-3 py-2 last:border-b-0 sm:pl-10"
                                    >
                                      <Checkbox
                                        aria-label={row.fileName + ' · ' + row.advertiser + ' · ' + row.offer}
                                        checked={chosen(row)}
                                        disabled={busy || blocked.has(group) || inOtherView(row)}
                                        onChange={(e) => change([row], e.target.checked)}
                                      />
                                      <span className="min-w-0 flex-1 text-sm">
                                        <span className="block wrap-anywhere">
                                          {byCreative
                                            ? row.advertiser
                                            : (row.creativeIndex != null ? `${row.creativeIndex + 1}. ` : '') +
                                              row.fileName}
                                        </span>
                                        <span className="block wrap-anywhere text-xs text-muted-foreground">
                                          {row.offer}
                                          {inOtherView(row)
                                            ? byCreative
                                              ? ' · Advertiser excluded'
                                              : ' · Creative excluded'
                                            : ''}
                                        </span>
                                      </span>
                                      <span className="flex items-center gap-1.5 text-xs">
                                        <span className={`size-2 rounded-full ${dots[row.result]}`} />
                                        {labels[row.result]}
                                      </span>
                                    </label>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
                <div className="grid gap-3 border-t px-4 py-4 sm:px-6">
                  {settingsError && (
                    <p role="alert" className="text-xs text-destructive">
                      {settingsError} No reviews released.
                    </p>
                  )}
                  {!emailTab && invalid && (
                    <p role="alert" className="text-xs text-destructive">
                      Check recipients under Emails.
                    </p>
                  )}
                  <div className="flex justify-between items-center gap-1">
                    <div aria-live="polite" className="text-sm">
                      <p className="font-medium">
                        {selected.length} review{selected.length === 1 ? '' : 's'} for {recipients} advertiser
                        {recipients === 1 ? '' : 's'}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {colors.map((color) => byColor(selected, color) + ' ' + color).join(' · ')}
                      </p>
                    </div>
                    {!emailTab && (
                      <Button
                        className="sm:hidden"
                        size="sm"
                        variant="ghost"
                        disabled={busy || !visible.length}
                        onClick={toggleAll}
                      >
                        {selected.length && selected.length === visible.length ? 'Clear all' : 'Select all'}
                      </Button>
                    )}
                  </div>
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" disabled={busy} onClick={close}>
                      Cancel
                    </Button>
                    <Button
                      disabled={busy || !selected.length || loading || invalid}
                      onClick={() => release.mutate(selected)}
                    >
                      {busy ? <LoaderCircle className="animate-spin" /> : <Send />}
                      {busy ? 'Releasing…' : enabledCount ? 'Release & email ' + enabledCount : 'Confirm release'}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </AlertDialog.Popup>
        </AlertDialog.Viewport>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
