import { useState } from 'react';
import { CheckCircle2, MapPin, Monitor, RotateCcw, Smartphone, Tablet } from 'lucide-react';
import { ApiError } from '../../api/client';
import { staffClockApi, type PersonHistory } from '../../api/staffClock';
import { useToast } from '../../context/ToastContext';
import { PersonLocations } from './PersonLocations';
import { AskLocationDialog, CheckReviewSheet, IssueList } from './QuickFix';
import { Spinner } from './StaffClockHeader';

/**
 * The staff window's "Check-in device" tab (prototype "Checks & devices"): the
 * device they check in with, shown as what it really is, everything to sort out
 * with quick fixes (server personIssues.ts), the last location they shared,
 * earlier devices, and a reset that says exactly what happens.
 */
const isComputer = (d: { form_factor: string; os?: string | null; label: string | null }) =>
  d.form_factor === 'desktop' || /^(Windows|macOS|Linux|ChromeOS)\b/.test(d.os ?? '') || /^(Windows|macOS|Linux)\b/.test(d.label ?? '');
const kindWord = (d: { form_factor: string; os?: string | null; label: string | null }) =>
  isComputer(d) ? 'computer' : d.form_factor === 'tablet' ? 'tablet' : 'phone';
const deviceName = (d: { form_factor: string; os?: string | null; browser?: string | null; label: string | null }) =>
  d.os && d.browser ? `${d.os} ${kindWord(d)} · ${d.browser}` : d.label || 'Registered device';
const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const time = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
const REVOKE_WORDS: Record<string, string> = {
  replaced_on_approval: 'replaced by a new device',
  signed_out_from_account: 'signed out by them',
  'Signed out by the office': 'reset by the office',
};
const REASONS = ['Lost or new phone', 'Wrong Google account', 'Shared computer', 'Other'];

export function StaffDeviceTab({ data, canManage, onChanged }: { data: PersonHistory; canManage: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [ask, setAsk] = useState(false);
  const [look, setLook] = useState<number | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [reason, setReason] = useState(REASONS[0]);
  const [busy, setBusy] = useState(false);
  const first = data.person.name.split(' ')[0];
  const d = data.device ?? null;
  const issues = data.issues ?? [];
  const lr = data.locationRequest ?? null;
  // Status of their location, and whether a request or live sharing is running (the map follows it).
  const [isLive, setIsLive] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const known = data.lastKnown ?? [];
  const lastSeen = [known[0]?.at, d?.location_at].filter(Boolean).sort().reverse()[0] ?? null;
  const ago = (iso: string | null) => {
    if (!iso) return '';
    const min = Math.round((openedAt - new Date(iso).getTime()) / 60000);
    return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 24 * 60 ? `${Math.round(min / 60)} h ago` : day(iso);
  };
  const locOff = d?.location_state === 'blocked' || d?.location_state === 'off' || d?.location_state === 'unavailable';
  const status = isLive ? { tone: 'green', word: 'Live now' } : d?.location_state === 'on' ? { tone: 'green', word: 'Location on' } : d?.location_state === 'blocked' ? { tone: 'red', word: 'Location blocked' } : locOff ? { tone: 'amber', word: 'Location off or not found' } : { tone: 'gray', word: 'Location not known yet' };
  const ctx = {
    person: { id: data.person.id, name: data.person.name },
    link: data.link ?? null,
    onChanged,
    onLookCloser: (id: number) => setLook(id),
    onAskLocation: () => setAsk(true),
  };

  const reset = async () => {
    if (!d) return;
    setBusy(true);
    try {
      await staffClockApi.deviceAction(d.id, 'revoke', `Reset by the office: ${reason}`);
      toast.success('Device reset', `${first} will be asked to sign in with Google again on the check-in page.`);
      setResetOpen(false);
      onChanged();
    } catch (e) {
      toast.error('Not reset', e instanceof ApiError ? e.message : 'Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const loc = d?.location_state;
  const locText = loc === 'on' ? `Working${d?.location_at ? ` (${day(d.location_at)} ${time(d.location_at)})` : ''}` : loc === 'blocked' ? 'Blocked on the phone' : loc === 'off' || loc === 'unavailable' ? 'Could not be found' : 'Not known yet';

  return (
    <div className="dv" data-testid="staff-device">
      {d ? (
        <>
          <div className="dv-card">
            <span className="dv-ico">{isComputer(d) ? <Monitor size={24} /> : d.form_factor === 'tablet' ? <Tablet size={24} /> : <Smartphone size={24} />}</span>
            <div className="dv-main">
              <b>{deviceName(d)}</b>
              <small>Signs in as {d.google_email}</small>
              {isComputer(d) && <em>A computer has no GPS: {first} checks in by scanning a QR code with a phone.</em>}
            </div>
            <span className={`sc-pill ${d.status === 'active' ? 'sc-tone-blue' : 'sc-tone-amber'}`}><i />{d.status === 'active' ? 'Ready to check in' : 'Waiting for approval'}</span>
          </div>
          <dl className="dv-facts">
            <div><dt>Set up</dt><dd>{day(d.registered_at)}</dd></div>
            <div><dt>Last check-in</dt><dd>{d.last_used_at ? `${day(d.last_used_at)}` : 'Not yet'}</dd></div>
            <div><dt>Location</dt><dd>{locText}</dd></div>
            <div><dt>Phone reminders</dt><dd>{d.reminders ? 'On' : 'Off'}</dd></div>
          </dl>
        </>
      ) : (
        <div className="dv-card" style={{ borderStyle: 'dashed' }}>
          <span className="dv-ico" style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}>—</span>
          <div className="dv-main">
            <b>No check-in device right now</b>
            <small>The next time {first} opens the check-in page, it asks for Google sign-in and sets up that phone or computer. Attendance history is kept.</small>
          </div>
        </div>
      )}

      {d && (
        <div className="pl-status" data-testid="location-status">
          <span className="pl-pill" data-tone={status.tone}><i />{status.word}</span>
          <small>
            {lastSeen ? `Last position ${ago(lastSeen)}` : 'No position yet'}
            {' · '}
            {d.auto_share ? 'Shares automatically when the school asks' : 'Asks each time before sharing'}
          </small>
        </div>
      )}
      {d && <PersonLocations personId={data.person.id} name={data.person.name} watching={lr?.status === 'pending'} onLive={setIsLive} />}


      <h3 className="dv-h">{issues.some((i) => i.severity !== 'info') ? 'Things to sort out' : issues.length ? 'Just so you know' : 'All good'}</h3>
      {issues.length ? <IssueList issues={issues} ctx={ctx} /> : (
        <div className="dv-ok"><CheckCircle2 size={18} />Nothing stops {first} from checking in.{data.card ? ' A staff card is a backup for days the phone fails.' : ''}</div>
      )}
      {data.card && issues.length > 0 && <div className="dv-ok"><CheckCircle2 size={18} />Has a staff QR card: a backup at the gate if the phone fails.</div>}

      {lr && (lr.status === 'declined' || lr.status === 'pending') && (
        <div className="dv-shared" data-testid="location-request">
          <b>{lr.status === 'declined' ? `${first} chose not to share (${time(lr.answeredAt)})` : `Asked for a fresh location at ${time(lr.createdAt)} · waiting`}</b>
          <small>Reason: {lr.reason}{lr.requestedBy ? ` · asked by ${lr.requestedBy}` : ''}</small>
        </div>
      )}

      {(data.earlierDevices?.length ?? 0) > 0 && (
        <div className="dv-earlier">
          <span>Earlier devices</span>
          {data.earlierDevices!.map((e) => (
            <span key={e.id}>{deviceName(e)} — {REVOKE_WORDS[e.revoke_reason ?? ''] ?? (e.revoke_reason?.startsWith('Reset by the office') ? e.revoke_reason.replace('Reset by the office: ', 'reset by the office: ').toLowerCase() : e.status)} {e.revoked_at ? `(${day(e.revoked_at)})` : ''}</span>
          ))}
        </div>
      )}

      {canManage && (
        <div className="dv-foot">
          {d ? (
            locOff
              ? <button type="button" className="sc-btn sc-btn-sm sc-btn-primary" onClick={() => setAsk(true)} data-testid="device-ask-location"><MapPin size={15} /> Ask to turn location on</button>
              : <button type="button" className="sc-btn sc-btn-sm sc-btn-primary" onClick={() => setAsk(true)} data-testid="device-ask-location" disabled={isLive}><MapPin size={15} /> {isLive ? 'Sharing live now' : 'Get a fresh location'}</button>
          ) : <span />}
          {d && <button type="button" className="sc-btn sc-btn-sm sc-btn-danger" onClick={() => setResetOpen(true)} data-testid="device-reset"><RotateCcw size={15} /> Reset device</button>}
        </div>
      )}

      {resetOpen && d && (
        <div className="qd-back" onClick={() => setResetOpen(false)}>
          <div className="qd" role="dialog" aria-modal="true" aria-label="Reset check-in device" onClick={(e) => e.stopPropagation()}>
            <h2>Reset {first}'s check-in device?</h2>
            <ul>
              <li>This {kindWord(d)} stops checking in for {first}.</li>
              <li>Next time, the check-in page asks {first} to sign in with Google, on this device or a new one.</li>
              <li>Attendance history stays. Reminders on this device stop.</li>
            </ul>
            <p>Why? (saved with the reset)</p>
            <div className="qd-chips">{REASONS.map((r) => <button key={r} type="button" className="qd-chip" aria-pressed={reason === r} onClick={() => setReason(r)}>{r}</button>)}</div>
            <div className="qd-actions">
              <button type="button" className="sc-btn" onClick={() => setResetOpen(false)} disabled={busy}>Cancel</button>
              <button type="button" className="sc-btn sc-btn-primary" style={{ background: 'var(--danger)', borderColor: 'var(--danger)' }} onClick={() => void reset()} disabled={busy} data-testid="device-reset-yes">{busy && <Spinner />}Reset device</button>
            </div>
          </div>
        </div>
      )}
      {ask && <AskLocationDialog person={ctx.person} locationOff={locOff} automatic={!!d?.auto_share} onClose={() => setAsk(false)} onSent={onChanged} />}
      {look != null && <CheckReviewSheet key={look} recordId={look} onClose={() => setLook(null)} onDecided={onChanged} />}
    </div>
  );
}
