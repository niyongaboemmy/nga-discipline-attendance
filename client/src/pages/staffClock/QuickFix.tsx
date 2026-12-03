import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Ban, Check, Copy, Info, MapPin, Search, X } from 'lucide-react';
import { ApiError } from '../../api/client';
import { staffClockApi, type CheckDetail, type IssueFix, type PersonIssue } from '../../api/staffClock';
import { usePermissions } from '../../hooks/usePermissions';
import { useToast } from '../../context/ToastContext';
import { Skeleton } from '../../components/common/Skeleton';
import { ClockMap, type MapPoint } from './ClockMap';
import { Spinner } from './StaffClockHeader';
import '../../styles/staffChecks.css';

/**
 * Quick fixes for anyone's check-in problems (owner request 2026-12-03): the
 * issue list (server personIssues.ts) with a button per fix, the "Ask for
 * location" dialog and the plain-language "Look closer" sheet. Used by the Gate
 * and by the Check-in device tab of the staff window.
 */
const FIX_LABEL: Record<IssueFix, string> = {
  allow_device: 'Allow',
  decline_device: 'Turn down',
  copy_link: 'Copy check-in link',
  look_closer: 'Look closer',
  confirm_checkout: 'Confirm',
  ask_location: 'Ask for location',
  scan_card: 'Scan their card',
};
/** fixes that change something (need the device-manager right) */
const NEEDS_MANAGE: IssueFix[] = ['allow_device', 'decline_device', 'confirm_checkout', 'ask_location'];

export interface QuickFixContext {
  person: { id: string; name: string };
  link?: string | null;
  /** the person's data changed: reload */
  onChanged: () => void;
  /** open the "Look closer" sheet for a record */
  onLookCloser: (recordId: number) => void;
  /** open the Ask for location dialog */
  onAskLocation: (person: { id: string; name: string }) => void;
}

export function IssueList({ issues, ctx, hideInfo = false }: { issues: PersonIssue[]; ctx: QuickFixContext; hideInfo?: boolean }) {
  const { can } = usePermissions();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const manage = can('STAFF_DEVICES_MANAGE');
  const first = ctx.person.name.split(' ')[0];
  const shown = hideInfo ? issues.filter((i) => i.severity !== 'info') : issues;

  const run = async (issue: PersonIssue, fix: IssueFix) => {
    const key = `${issue.key}:${fix}`;
    try {
      if (fix === 'copy_link') {
        if (!ctx.link) throw new Error('No link');
        await navigator.clipboard.writeText(ctx.link);
        toast.success('Check-in link copied', `Send it to ${first}: they sign in with Google once.`);
        return;
      }
      if (fix === 'look_closer' && issue.recordId) return ctx.onLookCloser(issue.recordId);
      if (fix === 'ask_location') return ctx.onAskLocation(ctx.person);
      if (fix === 'scan_card') {
        toast.success(`Scan ${first}'s card`, 'Use "Scan card" at the top of the Gate, inside the school area.');
        return;
      }
      setBusy(key);
      if ((fix === 'allow_device' || fix === 'decline_device') && issue.deviceId) {
        await staffClockApi.deviceAction(issue.deviceId, fix === 'allow_device' ? 'approve' : 'decline', fix === 'decline_device' ? 'Turned down by the office' : undefined);
        toast.success(fix === 'allow_device' ? `${first} can check in now` : 'Device turned down', fix === 'allow_device' ? 'The device is allowed.' : `${first} keeps the current device, if any.`);
      } else if (fix === 'confirm_checkout' && issue.recordId && issue.claim) {
        await staffClockApi.setCheckout(issue.recordId, issue.claim.time, `Confirmed what ${first} sent`);
        toast.success('Check-out saved', `${first} left at ${issue.claim.time}.`);
      }
      ctx.onChanged();
    } catch (e) {
      toast.error('That did not work', e instanceof ApiError ? e.message : 'Check the connection and try again.');
    } finally {
      setBusy(null);
    }
  };

  if (!shown.length) return null;
  return (
    <div className="qf-list" data-testid="issue-list">
      {shown.map((i) => (
        <div key={i.key} className="qf-item" data-sev={i.severity} data-issue={i.key}>
          <span className="qf-ico">{i.severity === 'block' ? <Ban size={16} /> : i.severity === 'warn' ? <AlertTriangle size={16} /> : <Info size={16} />}</span>
          <div className="qf-body">
            <div className="qf-title">{i.title}</div>
            <div className="qf-detail">{i.detail}</div>
            {i.fixes.length > 0 && (
              <div className="qf-fixes">
                {i.fixes.filter((f) => manage || !NEEDS_MANAGE.includes(f)).map((f, n) => (
                  <button key={f} type="button" className="qf-fix" data-primary={n === 0 || undefined} disabled={!!busy} onClick={() => void run(i, f)} data-fix={f}>
                    {busy === `${i.key}:${f}` && <Spinner />}
                    {f === 'copy_link' && <Copy size={13} />}
                    {f === 'ask_location' && <MapPin size={13} />}
                    {f === 'look_closer' && <Search size={13} />}
                    {f === 'confirm_checkout' && i.claim ? `Confirm ${i.claim.time}` : FIX_LABEL[f]}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

const REASONS = ['Meeting starting', 'Not at the gate yet', 'Checking you are safe', 'Duty assignment'];

export function AskLocationDialog({ person, onClose, onSent, locationOff = false, automatic = false }: { person: { id: string; name: string }; onClose: () => void; onSent?: () => void; locationOff?: boolean; automatic?: boolean }) {
  const toast = useToast();
  const [reason, setReason] = useState(REASONS[0]);
  const [mode, setMode] = useState<'once' | 'live'>('once');
  const [busy, setBusy] = useState(false);
  const first = person.name.split(' ')[0];
  const send = async () => {
    setBusy(true);
    try {
      const r = await staffClockApi.askLocation(person.id, reason, mode);
      const d = r.data;
      toast.success(
        d?.locationOff ? `Asked ${first} to turn location on` : d?.automatic ? `${first}'s phone shares automatically` : d?.notified ? `Sent to ${first}'s phone` : `${first} will see it on the check-in page`,
        d?.locationOff ? 'The check-in page shows them how, then shares the location.' : d?.automatic ? 'The map updates as soon as their check-in page is open.' : 'They choose whether to share. The map updates when they do.'
      );
      onSent?.();
      onClose();
    } catch (e) {
      toast.error('Not sent', e instanceof ApiError ? e.message : 'Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="qd-back" onClick={onClose}>
      <div className="qd" role="dialog" aria-modal="true" aria-label={`Ask ${first} for their location`} onClick={(e) => e.stopPropagation()}>
        <h2>{locationOff ? `Ask ${first} to turn location on?` : `Get ${first}'s location`}</h2>
        <ul>
          {locationOff ? (
            <li>Location is off or blocked on {first}'s phone. They get a message, and the check-in page shows how to turn it on, then shares.</li>
          ) : automatic ? (
            <li>{first} chose to share automatically: no question for them. Their phone sends the location as soon as the check-in page is open (a message opens it).</li>
          ) : (
            <li>{first} gets a message and decides: share, or not now.</li>
          )}
          <li>A phone only sends its location while the check-in page is open on it. The request ends after 30 minutes.</li>
        </ul>
        <div className="qd-chips" role="group" aria-label="How long">
          <button type="button" className="qd-chip" aria-pressed={mode === 'once'} onClick={() => setMode('once')}>Once</button>
          <button type="button" className="qd-chip" aria-pressed={mode === 'live'} onClick={() => setMode('live')}>Live for 15 min</button>
        </div>
        <p>{first} sees the reason:</p>
        <div className="qd-chips">
          {REASONS.map((r) => <button key={r} type="button" className="qd-chip" aria-pressed={reason === r} onClick={() => setReason(r)}>{r}</button>)}
        </div>
        <div className="qd-actions">
          <button type="button" className="sc-btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="sc-btn sc-btn-primary" onClick={() => void send()} disabled={busy} data-testid="ask-location-send">{busy && <Spinner />}{locationOff ? `Ask ${first}` : mode === 'live' ? 'Ask to share live' : `Ask ${first}`}</button>
        </div>
      </div>
    </div>
  );
}

/** "Look closer": was this person at school? The check in plain words, with the map. */
export function CheckReviewSheet({ recordId, onClose, onDecided }: { recordId: number; onClose: () => void; onDecided: () => void }) {
  const { can } = usePermissions();
  const toast = useToast();
  const [d, setD] = useState<CheckDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<'accepted' | 'invalid' | null>(null);
  const [removing, setRemoving] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    let alive = true;
    staffClockApi.checkDetail(recordId)
      .then((x) => alive && setD(x))
      .catch((e) => alive && setErr(e instanceof ApiError ? e.message : 'Could not load this check-in.'));
    return () => { alive = false; };
  }, [recordId]);

  const points = useMemo<MapPoint[]>(() => (d?.position ? [{ ...d.position, label: d.checkIn ?? 'Check-in', tone: d.needsReview ? 'amber' : 'green' }] : []), [d]);
  const first = d?.person.name.split(' ')[0] ?? '';
  const maxReading = d ? Math.max(30, ...d.readings) : 30;
  const main = d?.flags.find((f) => f.look) ?? d?.flags[0] ?? null;

  const decide = async (decision: 'accepted' | 'invalid') => {
    if (!d) return;
    setBusy(decision);
    try {
      await staffClockApi.review(d.recordId, decision, decision === 'accepted' ? 'Confirmed: they were at school' : note.trim());
      toast.success(decision === 'accepted' ? `${first}'s check-in is confirmed` : `${first}'s check-in was removed`, decision === 'accepted' ? 'It counts as usual.' : 'Today shows as absent unless the office fixes it.');
      onDecided();
      onClose();
    } catch (e) {
      toast.error('Not saved', e instanceof ApiError ? e.message : 'Check the connection and try again.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="sc-sheet-back" onClick={onClose}>
      <aside className="sc-sheet cr-sheet" role="dialog" aria-modal="true" aria-label="Look closer at a check-in" onClick={(e) => e.stopPropagation()} data-testid="check-review">
        <header className="sc-sheet-head">
          <div>
            <h2>{d ? d.person.name : 'Check-in'}</h2>
            {d && <p>Checked in at {d.checkIn ?? '—'} · {d.status === 'late' ? 'late' : 'on time'} · {d.insideZone ? 'inside the school area' : 'outside the school area'}</p>}
          </div>
          <button type="button" className="sc-btn sc-btn-sm" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </header>
        {err ? <div className="cr-body"><p className="sc-empty">{err}</p></div> : !d ? (
          <div className="cr-body" aria-busy="true"><Skeleton h={28} w="70%" /><Skeleton h={120} r={16} /><Skeleton h={220} r={16} /><Skeleton h={64} r={14} /></div>
        ) : (
          <>
            <div className="cr-body">
              <h3 className="cr-q">Was {first} at school?</h3>
              {main ? (
                <div className="cr-noticed">
                  <h3>What we noticed</h3>
                  <b>{main.title}</b>
                  <p>{main.means}</p>
                  {main.harmless && <p><strong>Often harmless:</strong> {main.harmless}</p>}
                </div>
              ) : <div className="cr-tip">Nothing unusual was noticed on this check-in.</div>}
              {d.readings.length > 0 ? (
                <div className="cr-readings" aria-label="Location readings">
                  {d.readings.slice(0, 6).map((r, n) => (
                    <div key={n} className="cr-reading"><span>{n === 0 ? 'Final' : `#${n}`}</span><span className="cr-bar"><i style={{ width: `${Math.max(3, (r / maxReading) * 100)}%` }} /></span><b>{Math.round(r)} m</b></div>
                  ))}
                  <small style={{ color: 'var(--text-tertiary)' }}>How precise each location reading was. Real GPS changes a little every time.</small>
                </div>
              ) : d.accuracy != null ? <div className="cr-tip">Location precision: {Math.round(d.accuracy)} m.</div> : null}
              {d.position ? (
                <ClockMap zones={d.zones} points={points} height={220} label={`Map: where ${first}'s phone was at check-in, and the school area`} />
              ) : <div className="cr-tip">The map is no longer available: the school keeps check-in locations only for a limited time.</div>}
              <div className="cr-facts">
                <div className="cr-fact"><small>How often for {first}</small><b>{d.pattern.flagged === 0 ? 'First time' : `${d.pattern.flagged} of last ${d.pattern.of}`}</b></div>
                <div className="cr-fact"><small>Device used</small><b>{d.device?.label ?? (d.source === 'card' ? 'Staff card' : '—')}</b></div>
                <div className="cr-fact"><small>Distance</small><b>{d.distance == null ? '—' : d.insideZone ? 'Inside' : `${Math.round(d.distance)} m away`}</b></div>
              </div>
              {main && <div className="cr-tip"><strong>What to do:</strong> {main.todo}</div>}
              {d.flags.length > 1 && <div className="cr-tip">Also noticed: {d.flags.filter((f) => f !== main).map((f) => f.title).join(' · ')}</div>}
              {removing && (
                <label>
                  <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Why remove it? (saved in the record)</span>
                  <textarea className="cr-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="For example: was not at school, confirmed by the head teacher" />
                </label>
              )}
            </div>
            {can('STAFF_DEVICES_MANAGE') && d.needsReview && (
              <div className="cr-actions">
                {!removing ? (
                  <>
                    <button type="button" className="sc-btn sc-btn-primary" disabled={!!busy} onClick={() => void decide('accepted')} data-testid="check-yes">{busy === 'accepted' ? <Spinner /> : <Check size={16} />} Yes, {first} was here</button>
                    <button type="button" className="sc-btn sc-btn-danger" disabled={!!busy} onClick={() => setRemoving(true)}>No, remove this check-in</button>
                    <button type="button" className="sc-btn" disabled={!!busy} onClick={onClose}>Decide later</button>
                  </>
                ) : (
                  <>
                    <button type="button" className="sc-btn sc-btn-danger" disabled={!!busy || note.trim().length < 3} onClick={() => void decide('invalid')} data-testid="check-no">{busy === 'invalid' && <Spinner />} Remove this check-in</button>
                    <button type="button" className="sc-btn" disabled={!!busy} onClick={() => setRemoving(false)}>Back</button>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
