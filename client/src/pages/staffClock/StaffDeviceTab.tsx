import { useState } from 'react';
import { CheckCircle2, MapPin, Monitor, RotateCcw, Smartphone, Tablet } from 'lucide-react';
import type { HistoryKind } from '../../api/staffClock';
import { ApiError } from '../../api/client';
import { staffClockApi, type PersonHistory } from '../../api/staffClock';
import { useToast } from '../../context/ToastContext';
import { PersonLocations } from './PersonLocations';
import { LocationChip } from './LocationChip';
import { agoWord, locationSentence } from './locationWords';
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
const DAY_WORD: Partial<Record<HistoryKind, string>> = { on_time: 'On time', late: 'Late', absent: 'Absent', invalid: 'Marked invalid', off: 'No school', today: 'Today' };
const shortDay = (d: string, today: string) =>
  d === today ? 'Today' : new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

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
  // The server's one answer (locationStatus.ts); the map's own live polling can only make it "live".
  const base = data.locationStatus ?? { state: 'unknown' as const, at: null, source: null, liveUntil: null, autoShare: !!d?.auto_share };
  const locStatus = isLive && base.state !== 'live' ? { ...base, state: 'live' as const } : !isLive && base.state === 'live' ? { ...base, state: 'on' as const } : base;
  const locOff = locStatus.state === 'blocked' || locStatus.state === 'off';
  const [mapFull, setMapFull] = useState(false);
  const online = locStatus.state === 'live';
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

  const locText = locStatus.state === 'live' ? 'Sharing live' : locStatus.state === 'on' ? `Working${locStatus.at ? ` (${day(locStatus.at)} ${time(locStatus.at)})` : ''}` : locStatus.state === 'blocked' ? 'Blocked on the phone' : locStatus.state === 'off' ? 'Could not be found' : 'Not known yet';

  const askButton = canManage && d ? (
    locOff
      ? <button type="button" className="sc-btn sc-btn-sm sc-btn-primary" onClick={() => setAsk(true)} data-testid="map-panel-ask"><MapPin size={15} /> Ask to turn location on</button>
      : <button type="button" className="sc-btn sc-btn-sm sc-btn-primary" onClick={() => setAsk(true)} disabled={online || lr?.status === 'pending'} data-testid="map-panel-ask"><MapPin size={15} /> {online ? 'Sharing live now' : lr?.status === 'pending' ? 'Waiting for their answer' : 'Get a fresh location'}</button>
  ) : null;

  // Full-screen map side panel: online or not, the device, the request, and the attendance history.
  const panelTop = (
    <section className="pp-card" data-online={online || undefined} data-testid="map-panel-status">
      <div className="pp-head">
        <span className="pp-dot" aria-hidden />
        <b>{online ? 'Online now' : 'Offline'}</b>
        <LocationChip status={locStatus} now={openedAt} compact />
      </div>
      <p>{online
        ? `Sharing live${locStatus.liveUntil ? ` until ${time(locStatus.liveUntil)}` : ''} · the map follows them`
        : locStatus.at ? `Last seen ${agoWord(locStatus.at, openedAt)}${locStatus.source === 'check_in' ? ' at check-in' : locStatus.source === 'check_out' ? ' at check-out' : locStatus.source === 'shared' ? ' when they shared' : ''}` : 'No position yet'}
      </p>
      {locStatus.state === 'blocked' && <p className="pp-warn">Location is blocked on their phone. Ask them to allow it for the check-in page.</p>}
      {d ? (
        <dl className="pp-facts">
          <div><dt>Device</dt><dd>{deviceName(d)}</dd></div>
          <div><dt>Sharing</dt><dd>{d.auto_share ? 'Automatic when the school asks' : 'Asks each time'}</dd></div>
          <div><dt>Last check-in</dt><dd>{d.last_used_at ? `${day(d.last_used_at)} ${time(d.last_used_at)}` : 'Not yet'}</dd></div>
        </dl>
      ) : <p>No check-in device right now.</p>}
      {lr && (lr.status === 'pending' || lr.status === 'declined') && (
        <p className="pp-req" data-state={lr.status}>{lr.status === 'pending' ? `Asked at ${time(lr.createdAt)} · waiting for ${first}` : `${first} chose not to share (${time(lr.answeredAt)})`}</p>
      )}
      {askButton}
    </section>
  );
  const s = data.summary;
  const recent = data.days.filter((x) => DAY_WORD[x.kind]).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14);
  const panelExtra = ({ date, keptFrom, setDate }: { date: string; today: string; keptFrom: string; setDate: (d: string) => void }) => (
    <section className="pp-hist" data-testid="map-panel-history">
      <div className="pl-h">Attendance</div>
      <dl className="pp-stats">
        <div><dt>Came</dt><dd>{s.attended}/{s.schoolDays}</dd></div>
        <div><dt>On time</dt><dd>{s.onTime}</dd></div>
        <div><dt>Late</dt><dd data-warn={s.late > 0 || undefined}>{s.late}</dd></div>
        <div><dt>Absent</dt><dd data-warn={s.absent > 0 || undefined}>{s.absent}</dd></div>
        <div><dt>Usual arrival</dt><dd>{s.avgIn ?? '—'}</dd></div>
        <div><dt>Rate</dt><dd>{s.rate != null ? `${s.rate}%` : '—'}</dd></div>
      </dl>
      <ol className="pp-days">
        {recent.map((x) => {
          const hasMap = x.date >= keptFrom;
          return (
            <li key={x.date}>
              <button type="button" aria-pressed={x.date === date} disabled={!hasMap} onClick={() => setDate(x.date)} title={hasMap ? 'Show this day on the map' : 'No positions kept for this day'}>
                <b>{shortDay(x.date, data.today)}</b>
                <span className="sc-num">{x.in ? `${x.in}${x.out ? ` – ${x.out}` : x.noOut ? ' · no check-out' : ''}` : '—'}</span>
                <em data-kind={x.kind}>{DAY_WORD[x.kind]}</em>
              </button>
            </li>
          );
        })}
        {recent.length === 0 && <li><span className="pp-none">No school days yet.</span></li>}
      </ol>
    </section>
  );
  const askDialog = ask ? <AskLocationDialog person={ctx.person} locationOff={locOff} automatic={!!d?.auto_share} onClose={() => setAsk(false)} onSent={onChanged} /> : null;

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
          <LocationChip status={locStatus} now={openedAt} />
          <small>
            {locationSentence(locStatus, openedAt).split(' · ').slice(1).join(' · ') || 'No position yet'}
            {' · '}
            {d.auto_share ? 'Shares automatically when the school asks' : 'Asks each time before sharing'}
          </small>
        </div>
      )}
      {d && <PersonLocations personId={data.person.id} name={data.person.name} watching={lr?.status === 'pending'} onLive={setIsLive} status={locStatus}
        panelTop={panelTop} panelExtra={panelExtra} overlay={mapFull ? askDialog : null} onFullChange={setMapFull} />}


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
      {!mapFull && askDialog}
      {look != null && <CheckReviewSheet key={look} recordId={look} onClose={() => setLook(null)} onDecided={onChanged} />}
    </div>
  );
}
