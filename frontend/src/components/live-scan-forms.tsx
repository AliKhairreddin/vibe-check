import { useState, type ReactNode } from 'react';
import { Check, Clipboard, FileUp, Radio } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import {
  discovery,
  instructions,
  metaId,
  parseJSON,
  post,
  prefix,
  root,
  snapshot,
  type Dashboard,
  type Monitor,
} from '@/lib/acp-live';

export const fieldStyle = 'min-h-9 w-full min-w-0 rounded-lg border bg-background px-2 text-sm';
export function Panel({
  title,
  description,
  close,
  children,
  wide = false,
}: {
  title: string;
  description: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Sheet
      open
      onOpenChange={(value) => {
        if (!value) close();
      }}
    >
      <SheetContent
        className={
          'data-[side=right]:w-full gap-0 overflow-y-auto ' +
          (wide ? 'data-[side=right]:sm:max-w-3xl' : 'data-[side=right]:sm:max-w-lg')
        }
      >
        <SheetHeader className="border-b p-5 pr-12">
          <SheetTitle className="wrap-anywhere text-xl">{title}</SheetTitle>
          <SheetDescription className="wrap-anywhere">{description}</SheetDescription>
        </SheetHeader>
        <div className="grid min-w-0 gap-5 p-5">{children}</div>
      </SheetContent>
    </Sheet>
  );
}

function Prompt({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState('');
  return (
    <div className="grid gap-2">
      <Button
        variant="outline"
        className="w-fit"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setState('copied');
          } catch {
            setState('manual');
          }
        }}
      >
        {state === 'copied' ? <Check /> : <Clipboard />}
        {state === 'copied' ? 'Copied' : label}
      </Button>
      {state === 'manual' && (
        <Textarea aria-label="Connector request" readOnly value={text} onFocus={(e) => e.target.select()} />
      )}
    </div>
  );
}

export function AccountForm({
  data,
  monitor,
  close,
  onSaved,
}: {
  data: Dashboard;
  monitor?: Monitor;
  close: () => void;
  onSaved: (id: string) => void;
}) {
  const [id, setId] = useState(monitor?.accountId ?? '');
  const [name, setName] = useState(monitor?.name ?? '');
  const [publisher, setPublisher] = useState(monitor?.publisherId ?? '');
  const [enabled, setEnabled] = useState(monitor?.enabled ?? true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [accounts, setAccounts] = useState<{ accountId: string; name: string }[]>([]);
  const [list, setList] = useState('');
  const accountId = metaId(id);
  const duplicate = !monitor && data.monitors.some((m) => m.accountId === accountId);
  const publisherActive = data.publishers.some((p) => p.publisherId === publisher);
  const changed = monitor && monitor.publisherId !== publisher;
  return (
    <Panel
      title={monitor ? 'Manage ad account' : 'Assign ad account'}
      description="Digital Nudge · Auto Coverage Pro"
      close={close}
    >
      {!monitor && (
        <details className="rounded-xl border p-3">
          <summary className="cursor-pointer font-medium">Find accounts with the Meta connector</summary>
          <div className="mt-3 grid gap-3">
            <p className="text-muted-foreground">
              Run this request in the signed-in Meta Ads chat. Only the account you assign is saved.
            </p>
            <Prompt text={discovery} label="Copy account request" />
            <Textarea
              aria-label="Account list"
              placeholder="Paste the account list"
              value={list}
              onChange={(e) => setList(e.target.value)}
            />
            <Button
              variant="outline"
              onClick={() => {
                try {
                  const rows = parseJSON(list);
                  if (
                    !Array.isArray(rows) ||
                    rows.some(
                      (r) =>
                        typeof r?.accountId !== 'string' || !metaId(r.accountId) || typeof r.name !== 'string',
                    )
                  )
                    throw Error('Check that the account IDs are strings and each account has a name.');
                  setAccounts(rows);
                  setError(rows.length ? '' : 'No accessible accounts returned.');
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              Show accounts
            </Button>
            {accounts.map((a) => (
              <button
                type="button"
                key={a.accountId}
                className="rounded-lg border p-2 text-left hover:bg-muted"
                onClick={() => {
                  setId(metaId(a.accountId));
                  setName(a.name);
                  setList('');
                  setAccounts([]);
                }}
              >
                {a.name} · {a.accountId}
              </button>
            ))}
          </div>
        </details>
      )}
      <form
        className="grid gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setPending(true);
          setError('');
          try {
            await post(root + '/accounts', {
              accountId,
              name: name.trim() || 'Meta ' + accountId,
              publisherId: publisher,
              enabled,
              revision: monitor?.revision ?? 0,
            });
            onSaved(accountId);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setPending(false);
          }
        }}
      >
        <label className="grid gap-2 font-medium">
          Meta account ID or Ads Manager link
          <Input
            value={id}
            onChange={(e) => setId(e.target.value)}
            disabled={!!monitor}
            placeholder="Paste an ID or account link"
            required
          />
        </label>
        {id && !accountId && (
          <p role="alert" className="text-destructive">
            Enter a numeric account ID or an Ads Manager link with an account ID.
          </p>
        )}
        {duplicate && (
          <p role="alert" className="text-destructive">
            Already assigned. Manage this account from the dashboard.
          </p>
        )}
        <label className="grid gap-2 font-medium">
          Account name
          <Input
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
            placeholder="Optional display name"
          />
        </label>
        <label className="grid gap-2 font-medium">
          ACP publisher
          <select className={fieldStyle} value={publisher} required onChange={(e) => setPublisher(e.target.value)}>
            <option value="">Select a publisher</option>
            {publisher && !publisherActive && <option value={publisher}>Inactive publisher</option>}
            {data.publishers.map((p) => (
              <option key={p.publisherId} value={p.publisherId}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs text-muted-foreground">
          Use an account dedicated to one publisher. Leave shared accounts unassigned. Access is verified during
          collection.
        </p>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Include in monitoring
        </label>
        {changed && (
          <p role="alert">
            Changing publisher starts a separate scan history. Previous observations stay with the original
            assignment.
          </p>
        )}
        <Button
          type="submit"
          disabled={pending || duplicate || !accountId || !publisher || (!publisherActive && enabled)}
        >
          {monitor ? 'Save changes' : 'Assign account'}
        </Button>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </form>
    </Panel>
  );
}

export function ScanForm({
  monitor,
  close,
  onSaved,
}: {
  monitor: Monitor;
  close: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [queued, setQueued] = useState(Boolean(monitor.requestedAt));
  return (
    <Panel title="Scan now" description={monitor.name + ' · ' + monitor.accountId} close={close}>
      <div className="grid gap-2 rounded-xl border bg-muted/20 p-4">
        <h3 className="flex items-center gap-2 font-semibold">
          <Radio size={16} />
          Mac collector
        </h3>
        <p className="text-muted-foreground">
          {queued
            ? 'Request queued. Waiting for a collection run.'
            : 'Queue a request for the next authorized collection run. The Mac must be awake and signed in.'}
        </p>
        <Button
          variant="outline"
          disabled={busy || queued}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await post(prefix(monitor) + '/request');
              setQueued(true);
              onSaved();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {queued ? 'Scan requested' : 'Request scan'}
        </Button>
      </div>
      <div className="grid gap-3">
        <h3 className="font-semibold">Import a Meta snapshot</h3>
        <p className="text-muted-foreground">
          Run the read-only request in the connected Meta Ads chat. Paste the response here or load its JSON file.
        </p>
        <details>
          <summary className="cursor-pointer text-sm">View read-only request</summary>
          <p className="mt-2 max-h-52 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-xs text-muted-foreground">
            {instructions(monitor)}
          </p>
        </details>
        <Prompt text={instructions(monitor)} label="Copy scan request" />
        <Textarea
          aria-label="Meta snapshot"
          placeholder="Paste the connector response"
          rows={5}
          className="max-h-48 min-h-32 font-mono text-xs"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setConfirm(false);
          }}
        />
        <label className="flex items-center gap-2 font-medium">
          <FileUp size={16} />
          Load JSON file
        </label>
        <Input
          type="file"
          aria-label="Load JSON file"
          accept=".json,application/json"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            if (file.size > 4_000_000) {
              setError('Use a file smaller than 4 MB.');
              return;
            }
            setValue(await file.text());
            setConfirm(false);
          }}
        />
        <p className="text-xs text-muted-foreground">
          Private to owners. Full media links are used once. Attach a recording or image when only a preview is
          available.
        </p>
        {confirm && (
          <p role="alert">
            This snapshot contains no ads. Confirm the account had no active or recently delivering ads.
          </p>
        )}
        <Button
          disabled={busy || !value.trim()}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              const data = snapshot(value, monitor);
              if (data.complete && data.items.length === 0 && data.expected === 0 && !confirm) {
                setConfirm(true);
                return;
              }
              await post(prefix(monitor) + '/inventory', data);
              onSaved();
              close();
            } catch (e) {
              setError((e as Error).message);
              onSaved();
            } finally {
              setBusy(false);
            }
          }}
        >
          {confirm ? 'Confirm empty inventory' : 'Check inventory'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </Panel>
  );
}
