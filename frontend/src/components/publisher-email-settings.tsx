import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useState } from 'react';
import { LoaderCircle, Mail, Pencil, X } from 'lucide-react';
import { requestJson } from '@/lib/api';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Switch } from './ui/switch';

export type Advertiser = { client_id: string; advertiser: string };
type Saved = { to: string[]; cc: string[]; replyTo: string; version: number; enabled: boolean };
type RecordData = Saved & { sending_enabled: boolean; sender: string };
type Draft = { to: string; cc: string; replyTo: string; enabled: boolean };
type Setting = { saved?: RecordData; error?: boolean; draft?: Draft };
const path = (id: string) => '/api/client/' + encodeURIComponent(id) + '/release-emails/recipients';
const fields = (saved: Saved): Draft => ({
  enabled: saved.enabled,
  to: saved.to.join(', '),
  cc: saved.cc.join(', '),
  replyTo: saved.replyTo,
});
const addresses = (text: string) => [
  ...new Set(
    text
      .split(/[,;\n]/)
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean),
  ),
];
const valid = (s: string) => s.length <= 254 && /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(s);

function problem(value: Draft) {
  const to = addresses(value.to),
    cc = addresses(value.cc);
  if (value.enabled && !to.length) return 'Enter at least one recipient.';
  if ([...to, ...cc].some((s) => !valid(s)) || (value.replyTo.trim() && !valid(value.replyTo.trim())))
    return 'Check the email addresses. Separate addresses with commas.';
  if (new Set([...to, ...cc]).size > 50 || cc.length > 49) return 'Use up to 50 recipients in total.';
}

// Pin addresses to the preview the publisher sees. No contact lists in browser storage.
export function useRecipients(advertisers: Advertiser[]) {
  const [records, setRecords] = useState<Record<string, Setting>>({});
  const keys = JSON.stringify(advertisers.map((a) => a.client_id));
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15000);
    for (const id of JSON.parse(keys) as string[]) {
      const load = (record: Setting) => {
        if (live) setRecords((current) => ({ ...current, [id]: record }));
      };
      requestJson<RecordData>(path(id), { signal: controller.signal })
        .then((saved) => load({ saved }))
        .catch(() => load({ error: true }));
    }
    return () => {
      live = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [keys]);
  const entries = advertisers.map(({ client_id: id, advertiser }) => {
    const { saved, draft, error } = records[id] ?? {};
    const value = draft ?? (saved && fields(saved));
    const enabled = !!(saved?.sending_enabled && value?.enabled);
    const dirty = !!(saved && draft && JSON.stringify(fields(saved)) !== JSON.stringify(draft));
    const update = (delta: Partial<Draft>) =>
      setRecords((current) => ({
        ...current,
        [id]: {
          ...current[id],
          draft: { ...value!, ...delta },
        },
      }));
    return { id, advertiser, saved, value, enabled, dirty, error, update, problem: value && problem(value) };
  });
  async function save(ids: string[]) {
    const targets = entries.filter((e) => ids.includes(e.id));
    const bad = targets.find((e) => e.problem);
    if (bad) throw new Error(bad.advertiser + ' · ' + bad.problem);
    const emails: { client_id: string; version: number }[] = [];
    for (const row of targets) {
      if (!row.saved || !row.value) continue;
      let version = row.saved.version;
      if (row.dirty) {
        const { to, cc, replyTo, enabled } = row.value;
        let updated: Saved;
        try {
          updated = await requestJson<Saved>(path(row.id), {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              version,
              enabled,
              to: addresses(to),
              cc: addresses(cc),
              replyTo: replyTo.trim(),
            }),
          });
        } catch (e) {
          throw new Error(
            row.advertiser + ' · ' + (e instanceof Error ? e.message : 'Could not save recipients.'),
          );
        }
        version = updated.version;
        setRecords((current) => ({ ...current, [row.id]: { saved: { ...row.saved!, ...updated } } }));
      }
      if (row.enabled) emails.push({ client_id: row.id, version });
    }
    return emails;
  }
  return { entries, save };
}

export function RecipientList({
  entries,
  busy,
  counts,
}: {
  entries: ReturnType<typeof useRecipients>['entries'];
  busy: boolean;
  counts?: Map<string, number>;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-xs leading-5 text-muted-foreground">
        Each email links only to that advertiser’s new results and requires their login.{' '}
        {counts
          ? 'Turning email off still releases the reviews. Confirming saves your settings for future releases.'
          : 'Turn on email for each advertiser you want to notify. Saving settings sends nothing.'}
      </p>
      {entries.map(({ id, advertiser, saved, enabled, value, update, error, problem }) => {
        const edit = expanded.includes(id);
        const open = (show: boolean) =>
          setExpanded((prev) => (show ? [...prev, id] : prev.filter((key) => key !== id)));
        return (
          <div key={id} className="grid min-w-0 gap-3 rounded-xl border p-3">
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="wrap-anywhere text-sm font-semibold">
                  {advertiser}
                  {counts && (
                    <span className="ml-2 text-xs font-normal text-muted-foreground">
                      {counts.get(id)} {counts.get(id) === 1 ? 'review' : 'reviews'}
                    </span>
                  )}
                </p>
                {error ? (
                  <p role="alert" className="text-xs text-destructive">
                    Recipients unavailable. Email is off.
                  </p>
                ) : !value ? (
                  <span className="text-xs text-muted-foreground">Loading recipients…</span>
                ) : (
                  <p className="wrap-anywhere text-xs leading-5 text-muted-foreground">
                    {!saved?.sending_enabled
                      ? 'Email unavailable'
                      : enabled
                        ? value.to || 'Add recipients'
                        : 'Email off'}
                    {enabled && value.cc ? ' · CC ' + value.cc : ''}
                  </p>
                )}
              </div>
              {!!value && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={(edit ? 'Collapse ' : 'Edit ') + advertiser + ' recipients'}
                    aria-expanded={edit}
                    onClick={() => open(!edit)}
                  >
                    {edit ? (
                      'Done'
                    ) : (
                      <>
                        <Pencil />
                        {value.to ? 'Edit' : 'Add'}
                      </>
                    )}
                  </Button>
                  <Switch
                    aria-label={'Email ' + advertiser}
                    checked={value.enabled}
                    disabled={busy || (!saved?.sending_enabled && !value.enabled)}
                    onCheckedChange={(checked) => {
                      update({ enabled: checked });
                      if (checked && !value.to) open(true);
                    }}
                  />
                </>
              )}
            </div>
            {edit && value && (
              <fieldset disabled={busy} className="grid min-w-0 gap-3 border-t pt-3 text-xs font-medium">
                <label className="grid min-w-0 gap-1.5">
                  To
                  <Input
                    aria-label={advertiser + ' recipients'}
                    autoComplete="off"
                    inputMode="email"
                    placeholder="reviewer@company.com, team@company.com"
                    value={value.to}
                    onChange={(e) => update({ to: e.target.value })}
                  />
                </label>
                <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                  <label className="grid min-w-0 gap-1.5">
                    CC (optional)
                    <Input
                      aria-label={advertiser + ' CC'}
                      inputMode="email"
                      autoComplete="off"
                      value={value.cc}
                      onChange={(e) => update({ cc: e.target.value })}
                    />
                  </label>
                  <label className="grid min-w-0 gap-1.5">
                    Reply to (optional)
                    <Input
                      aria-label={advertiser + ' reply to'}
                      inputMode="email"
                      autoComplete="off"
                      value={value.replyTo}
                      onChange={(e) => update({ replyTo: e.target.value })}
                    />
                  </label>
                </div>
                <p className="font-normal text-muted-foreground">
                  Separate addresses with commas. {saved?.sender && 'Sent from ' + saved.sender + '.'}
                </p>
              </fieldset>
            )}
            {problem && (
              <p role="alert" className="text-xs text-destructive">
                {problem}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function EmailSettings({ advertisers }: { advertisers: Advertiser[] }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!saving) setOpen(value);
      }}
    >
      <Button
        size="sm"
        className="max-sm:size-9"
        variant="outline"
        onClick={() => setOpen(true)}
        aria-label="Email settings"
        title="Email settings"
      >
        <Mail />
        <span className="hidden sm:inline">Email settings</span>
      </Button>
      {open && (
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Viewport className="fixed inset-0 z-50 grid place-items-center p-3">
            <Dialog.Popup className="flex max-h-[90dvh] w-full min-w-0 max-w-xl flex-col rounded-2xl bg-popover p-4 text-popover-foreground shadow-xl sm:p-6">
              <div className="mb-3 flex items-center justify-between">
                <Dialog.Title className="text-lg font-semibold">Release email settings</Dialog.Title>
                <Dialog.Close disabled={saving} aria-label="Close">
                  <X className="size-4" />
                </Dialog.Close>
              </div>
              <ContactForm
                advertisers={advertisers}
                saving={saving}
                setSaving={setSaving}
                close={() => setOpen(false)}
              />
            </Dialog.Popup>
          </Dialog.Viewport>
        </Dialog.Portal>
      )}
    </Dialog.Root>
  );
}

function ContactForm({
  advertisers,
  saving,
  setSaving,
  close,
}: {
  advertisers: Advertiser[];
  saving: boolean;
  setSaving: (value: boolean) => void;
  close: () => void;
}) {
  const { entries, save } = useRecipients(advertisers);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const dirty = entries.some((e) => e.dirty);
  async function submit() {
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      await save(entries.map((e) => e.id));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save recipients.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <div className="overflow-y-auto">
        <RecipientList entries={entries} busy={saving} />
      </div>
      {error && (
        <p className="pt-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {saved && !dirty && (
        <p className="pt-2 text-sm" role="status">
          Recipients saved. No email sent.
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" disabled={saving} onClick={close}>
          {saved && !dirty ? 'Done' : 'Cancel'}
        </Button>
        <Button onClick={() => void submit()} disabled={!dirty || saving || entries.some((e) => !!e.problem)}>
          {saving && <LoaderCircle className="animate-spin" />}Save recipients
        </Button>
      </div>
    </>
  );
}
