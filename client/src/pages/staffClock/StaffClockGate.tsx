import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { BellRing, Check, ChevronLeft, ChevronRight, Clock, CreditCard, ScanLine, ShieldAlert, Volume2, VolumeX, X } from 'lucide-react';
import '../../styles/staffClock.css';
import '../../styles/staffGate.css';
import { ApiError } from '../../api/client';
import { staffClockApi, type Overview } from '../../api/staffClock';
import { usePermissions } from '../../hooks/usePermissions';
import { useToast } from '../../context/ToastContext';
import { useEventStream } from '../../hooks/useEventStream';
import { UserAvatar } from '../../components/common/UserAvatar';
import { ErrorState } from '../../components/common/ErrorState';
import { StaffHistoryModal } from './StaffHistoryModal';
import { LocationChip } from './LocationChip';
import '../../styles/staffChecks.css';
import { AskLocationDialog, CheckReviewSheet, IssueList } from './QuickFix';
import type { LocationStatus, PersonIssue } from '../../api/staffClock';
import { agoText, gateHeadline, gateModel, hhmm, toMin, type GateCheck, type GateKind, type GateMode, type GateWaiting } from './gate';

/**
 * Gate view (/staff/clock/gate): for the leader standing at the gate. One screen,
 * live: how many are in, the countdown to the next start, who is still expected
 * (late first), who just walked in, and the check-ins that wait for a yes.
 * A phone shows one list at a time (dark, large targets); a desktop shows three
 * columns. "Leaving" turns it into the end-of-day picture.
 */

/** The server pushes every check-in; this re-read is only the safety net behind it. */
const REFRESH_MS = 20_000;
const SOUND_KEY = 'tendo.gate.sound';
type Tab = 'wait' | 'events' | 'check' | 'off';
type Filter = 'all' | GateKind | 'off';
type Sheet = { kind: 'person'; who: GateWaiting } | { kind: 'all' } | null;

/** A short, soft tone for each new arrival (only after the leader turns sound on). */
function chime(ctx: AudioContext | null) {
  if (!ctx) return;
  try {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.4);
  } catch { /* no sound is fine */ }
}

const Ring: React.FC<{ done: number; total: number; label: string }> = ({ done, total, label }) => {
  const r = 56;
  const c = 2 * Math.PI * r;
  const share = total ? Math.min(1, done / total) : 0;
  return (
    <div className="gt-ring">
      <svg role="img" aria-label={`${done} of ${total} ${label}`} viewBox="0 0 128 128">
        <circle cx="64" cy="64" r={r} className="gt-ring-track" />
        {share > 0 && <circle cx="64" cy="64" r={r} className="gt-ring-fill" strokeDasharray={`${share * c} ${c}`} transform="rotate(-90 64 64)" />}
      </svg>
      <div className="gt-ring-text"><b className="sc-num">{done}</b><span>of {total} {label}</span></div>
    </div>
  );
};

export const StaffClockGate: React.FC = () => {
  const { can } = usePermissions();
  const toast = useToast();
  const [ov, setOv] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  /** this device's clock, read on a timer (never during render) */
  const [now, setNow] = useState(() => Date.now());
  const [mode, setMode] = useState<GateMode>('in');
  const [tab, setTab] = useState<Tab>('wait');
  const [filter, setFilter] = useState<Filter>('all');
  /** the right column: everyone, only on time, only late (or left early), or only the check-ins to confirm */
  const [feed, setFeed] = useState<'all' | 'ok' | 'warn' | 'check'>('all');
  const [sent, setSent] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [person, setPerson] = useState<{ id: string; name: string; tab?: 'device' } | null>(null);
  /** quick fixes: one person's problems, everyone's problems, a check to look at, a location to ask */
  const [fixFor, setFixFor] = useState<{ id: string; name: string } | null>(null);
  const [fixAll, setFixAll] = useState(false);
  const [locOpen, setLocOpen] = useState(false);
  const [locPick, setLocPick] = useState<'all' | 'live' | 'on' | 'off'>('all');
  const [look, setLook] = useState<number | null>(null);
  const [askFor, setAskFor] = useState<{ id: string; name: string; off?: boolean; auto?: boolean } | null>(null);
  const [sound, setSound] = useState(() => { try { return localStorage.getItem(SOUND_KEY) === '1'; } catch { return false; } });
  const audio = useRef<AudioContext | null>(null);
  const seen = useRef<Set<string> | null>(null);
  const soundRef = useRef(sound);
  useEffect(() => { soundRef.current = sound; }, [sound]);

  const load = useCallback(async () => {
    try {
      const v = await staffClockApi.overview();
      setOv(v);
      setLoadedAt(Date.now());
      setNow(Date.now());
      setError(null);
      // A new check-in since the last look: the tone, so the leader need not watch the screen.
      const keys = new Set(v.rows.filter((r) => r.checkIn).map((r) => `${r.userId}@${r.checkIn}`));
      if (seen.current && soundRef.current && [...keys].some((k) => !seen.current!.has(k))) chime(audio.current);
      seen.current = keys;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Check the connection and try again.');
    }
  }, []);

  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    const poll = window.setInterval(() => { if (!document.hidden) void load(); }, REFRESH_MS);
    const clock = window.setInterval(() => setNow(Date.now()), 10_000);
    const onShow = () => { if (!document.hidden) void load(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { window.clearTimeout(first); window.clearInterval(poll); window.clearInterval(clock); document.removeEventListener('visibilitychange', onShow); };
  }, [load]);

  // Real time: the server says "something changed" the moment a check-in, check-out,
  // card scan or review is saved, and the page re-reads at once. Several at the same
  // moment (the 07:30 rush) become one re-read.
  const pending = useRef<number | null>(null);
  const refreshSoon = useCallback(() => {
    if (pending.current != null) return;
    pending.current = window.setTimeout(() => { pending.current = null; void load(); }, 250);
  }, [load]);
  useEffect(() => () => { if (pending.current != null) window.clearTimeout(pending.current); }, []);
  const stream = useEventStream<{ type: string }>('/api/staff/clock/stream', refreshSoon, { onReconnect: refreshSoon });
  // Only a dropped connection is shown as such; without push (not allowed, or still connecting) the 20 s refresh carries on.
  const live = stream !== 'reconnecting' && !error;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.sh-overlay')) setSheet(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The school's clock: the server's minute, moved on by the time since it answered.
  const local = new Date(now);
  const nowMin = ov?.now ? (toMin(ov.now.at) ?? 0) + Math.max(0, Math.floor((now - loadedAt) / 60_000)) : local.getHours() * 60 + local.getMinutes();
  const model = useMemo(() => (ov ? gateModel(ov, nowMin, mode) : null), [ov, nowMin, mode]);
  /** today's problems per person (server personIssues.ts), only those worth fixing */
  const issuesBy = useMemo(() => {
    const m = new Map<string, { name: string; issues: PersonIssue[] }>();
    for (const r of ov?.rows ?? []) {
      const list = (r.issues ?? []).filter((i) => i.severity !== 'info');
      if (list.length) m.set(r.userId, { name: r.name, issues: r.issues ?? [] });
    }
    return m;
  }, [ov]);
  /** today's location status per person (server locationStatus.ts) */
  const locBy = useMemo(() => {
    const m = new Map<string, LocationStatus>();
    for (const r of ov?.rows ?? []) if (r.location) m.set(r.userId, r.location);
    return m;
  }, [ov]);
  const liveNow = useMemo(() => (ov?.rows ?? []).filter((r) => r.location?.state === 'live'), [ov]);
  /** everyone with a known location, live first, then on, then off / blocked, then not known */
  const locRows = useMemo(() => {
    const rank = { live: 0, on: 1, blocked: 2, off: 3, unknown: 4 } as const;
    return (ov?.rows ?? []).filter((r) => r.location && r.status !== 'day_off')
      .sort((a, b) => rank[a.location!.state] - rank[b.location!.state] || (b.location!.at ?? '').localeCompare(a.location!.at ?? '') || a.name.localeCompare(b.name));
  }, [ov]);
  const locCount = (k: 'live' | 'on' | 'off') => locRows.filter((r) => (k === 'off' ? r.location!.state === 'off' || r.location!.state === 'blocked' : r.location!.state === k)).length;
  const locShown = locPick === 'all' ? locRows : locRows.filter((r) => (locPick === 'off' ? r.location!.state === 'off' || r.location!.state === 'blocked' : r.location!.state === locPick));
  const locChip = (id: string, name: string) => {
    const st = locBy.get(id);
    return st ? <LocationChip status={st} now={now} compact card testId="gate-location"
      onOpenMap={() => setPerson({ id, name, tab: 'device' })}
      onAsk={can('STAFF_DEVICES_MANAGE') ? () => setAskFor({ id, name, off: st.state === 'blocked' || st.state === 'off', auto: st.autoShare }) : undefined} /> : null;
  };
  const head = model ? gateHeadline(model) : null;
  const key = (id: string) => `${mode}:${id}`;
  const toRemind = model ? model.remindIds.filter((id) => !sent.has(key(id))) : [];

  const remind = async (ids: string[], label: string) => {
    if (!ids.length || busy) return;
    setBusy(label);
    try {
      const res = await staffClockApi.nudge(mode, ids);
      const d = res.data;
      const rest = d ? [d.noReminders ? `${d.noReminders} without reminders on their phone` : '', d.already ? `${d.already} already reminded today` : '', d.notNeeded ? `${d.notNeeded} no longer need it` : ''].filter(Boolean).join(' · ') : '';
      if (d?.sent) toast.success(d.sent === 1 ? 'Reminder sent' : `Reminders sent to ${d.sent} people`, rest || 'They get a notification on their phone.');
      else toast.info('Nobody could be reminded', rest || 'Ask them to turn reminders on from the check-in page.');
      setSent((cur) => new Set([...cur, ...ids.map(key)]));
      setSheet(null);
      void load();
    } catch (e) {
      toast.error('Reminder not sent', e instanceof ApiError ? e.message : 'Check the connection and try again.');
    } finally {
      setBusy(null);
    }
  };

  const confirmHere = async (c: GateCheck) => {
    if (busy) return;
    setBusy(`check${c.recordId}`);
    try {
      await staffClockApi.review(c.recordId, 'accepted', 'Seen at the gate');
      toast.success(`${c.name} confirmed`, 'The check-in counts.');
      await load();
    } catch (e) {
      toast.error('Not confirmed', e instanceof ApiError ? e.message : 'Check the connection and try again.');
    } finally {
      setBusy(null);
    }
  };

  const toggleSound = () => {
    const on = !sound;
    setSound(on);
    try { localStorage.setItem(SOUND_KEY, on ? '1' : '0'); } catch { /* private mode */ }
    if (on) {
      try {
        audio.current = audio.current ?? new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
        void audio.current.resume();
        chime(audio.current);
      } catch { /* no audio on this device */ }
      toast.info('Sound on', 'A short tone for every new check-in.');
    } else toast.info('Sound off');
  };

  const words = mode === 'in'
    ? { ring: 'here', wait: 'Expected', waitTitle: 'Still expected', events: 'Arrived', eventsTitle: 'Live arrivals', emptyWait: 'Everyone expected today is in.', emptyEvents: 'Nobody has checked in yet.', late: 'Late', soon: 'Due soon', later: 'Later' }
    : { ring: 'left', wait: 'Inside', waitTitle: 'Still inside', events: 'Left', eventsTitle: 'Just left', emptyWait: 'Nobody is inside.', emptyEvents: 'Nobody has checked out yet.', late: 'Day over', soon: 'Ending soon', later: 'Later' };

  const showOff = filter === 'off';
  const waiting = model && !showOff ? (filter === 'all' ? model.waiting : model.waiting.filter((w) => w.kind === filter)) : [];
  /** The day-off list: a tab on a phone, a filter on a desktop, and the day-off numbers open it. */
  const openOff = () => { setFilter('off'); setTab('off'); };
  const events = model ? (feed === 'ok' ? model.events.filter((e) => !e.warn) : feed === 'warn' ? model.events.filter((e) => e.warn) : feed === 'check' ? [] : model.events) : [];
  const warnEvents = model ? model.events.filter((e) => e.warn).length : 0;
  // The numbers on the left are filters: a second click on the same one shows everyone again.
  const pickFeed = (f: 'ok' | 'warn' | 'check') => () => { const next = feed === f ? 'all' : f; setFeed(next); setTab(next === 'check' ? 'check' : 'events'); };
  const countRows = model ? [
    { key: 'ok', dot: 'blue', label: mode === 'in' ? 'On time' : 'Left on time', n: model.events.length - warnEvents, on: feed === 'ok', open: pickFeed('ok') },
    { key: 'warn', dot: 'amber', label: mode === 'in' ? 'Arrived late' : 'Left early', n: warnEvents, on: feed === 'warn', open: pickFeed('warn') },
    { key: 'wait', dot: 'gray', label: words.waitTitle, n: model.waiting.length, on: false, open: () => { setFilter('all'); setTab('wait'); } },
    { key: 'check', dot: 'amber', label: 'To check', n: model.checks.length, on: feed === 'check', open: pickFeed('check') },
    { key: 'off', dot: 'muted', label: 'Day off today', n: model.dayOff, on: showOff, open: () => { if (showOff) { setFilter('all'); setTab('wait'); } else openOff(); } },
    { key: 'fix', dot: 'amber', label: 'Need a fix', n: issuesBy.size, on: fixAll, open: () => setFixAll(true) },
    ...(locRows.length ? [{ key: 'loc', dot: liveNow.length ? 'live' : 'blue', label: liveNow.length ? `Location · ${liveNow.length} live` : 'Location on', n: locRows.filter((r) => r.location!.state === 'live' || r.location!.state === 'on').length, on: locOpen, open: () => { setLocPick(liveNow.length ? 'live' : 'all'); setLocOpen(true); } }] : []),
  ] : [];
  const feedTitle = feed === 'ok' ? (mode === 'in' ? 'Arrived on time' : 'Left on time') : feed === 'warn' ? (mode === 'in' ? 'Arrived late' : 'Left early') : feed === 'check' ? 'To check' : words.eventsTitle;
  const clock = hhmm(nowMin);
  const dateLabel = ov ? new Date(`${ov.date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) : '';
  const remindLabel = toRemind.length ? `Remind ${toRemind.length === 1 ? '1 person' : `all ${toRemind.length}`}` : model?.remindIds.length ? 'All reminded' : 'Nobody to remind';

  return (
    <div className="gt" data-tab={tab} data-mode={mode} data-testid="gate">
      <header className="gt-top">
        <Link to="/staff/clock" className="gt-back" aria-label="Back to Staff attendance" data-testid="gate-back"><ChevronLeft size={22} /><span>Staff attendance</span></Link>
        <h1 className="gt-title">Gate</h1>
        <div className="gt-seg gt-mode" role="group" aria-label="Arriving or leaving">
          <button type="button" aria-pressed={mode === 'in'} onClick={() => { setMode('in'); setFilter('all'); setFeed('all'); }}>Arriving</button>
          <button type="button" aria-pressed={mode === 'out'} onClick={() => { setMode('out'); setFilter('all'); setFeed('all'); }} data-testid="gate-leaving">Leaving</button>
        </div>
        <span className="gt-grow" />
        <span className="gt-date">{dateLabel}</span>
        <span className="gt-live" data-state={live ? 'live' : 'wait'} data-testid="gate-live" aria-label={`${live ? 'Live' : 'Reconnecting'}, ${clock}`} title={live ? 'Live: updates the moment someone checks in' : 'Reconnecting. Still refreshing every 20 seconds.'}><i /><em>{live ? 'Live' : 'Reconnecting'} · </em><b className="sc-num">{clock}</b></span>
        {can('STAFF_CLOCK_SCAN') && <Link to="/staff/clock/scan" className="gt-btn gt-top-scan"><ScanLine size={18} />Scan card</Link>}
        <button type="button" className="gt-icon" aria-pressed={sound} aria-label={sound ? 'Sound for each check-in: on' : 'Sound for each check-in: off'} onClick={toggleSound}>{sound ? <Volume2 size={21} /> : <VolumeX size={21} />}</button>
      </header>

      {error && !ov && <div className="gt-fill"><ErrorState message={error} onRetry={() => void load()} /></div>}
      {!ov && !error && (
        <div className="gt-main" aria-label="Loading the gate" aria-busy="true">
          <div className="gt-left"><div className="gt-hero"><div className="sc-skel gt-skel-ring" /><div className="sc-skel gt-skel-card" /></div></div>
          <section className="gt-col gt-col-wait">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="sc-skel gt-skel-row" />)}</section>
          <section className="gt-col gt-col-feed">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="sc-skel gt-skel-row" />)}</section>
        </div>
      )}

      {ov && model && head && (
        <div className="gt-main">
          {error && <p className="gt-stale" role="status">No connection. Showing {hhmm(toMin(ov.now?.at) ?? nowMin)}. <button type="button" onClick={() => void load()}>Try again</button></p>}
          <div className="gt-left">
            <div className="gt-hero">
              <Ring done={model.done} total={model.total} label={words.ring} />
              <div className="gt-hero-side">
                <div className="gt-next" data-tone={head.tone} data-testid="gate-next">
                  <span>{head.kicker}</span>
                  <b>{head.line}</b>
                  <Clock size={24} aria-hidden />
                </div>
                <p className="gt-mini sc-num">
                  <span><b>{model.waiting.length}</b> {mode === 'in' ? 'expected' : 'inside'}</span>
                  <span data-warn={model.counts.late > 0 || undefined}><b>{model.counts.late}</b> {mode === 'in' ? 'late' : 'over'}</span>
                  <button type="button" onClick={openOff} aria-label={`${model.dayOff} on a day off today. Show the list`}><b>{model.dayOff}</b> off</button>
                  {liveNow.length > 0 && <button type="button" data-live onClick={() => setPerson({ id: liveNow[0].userId, name: liveNow[0].name, tab: 'device' })} aria-label={`${liveNow.length} sharing their location live. Open the map`} data-testid="gate-live-count"><b>{liveNow.length}</b> sharing live</button>}
                </p>
              </div>
            </div>
            {/* Every number opens the people behind it. */}
            <div className="gt-counts sc-num" role="group" aria-label="Today in numbers" data-testid="gate-counts">
              {countRows.map((c) => (
                <button key={c.key} type="button" aria-pressed={c.on} onClick={c.open} data-count={c.key}>
                  <i data-dot={c.dot} /><span>{c.label}</span><b>{c.n}</b><ChevronRight size={16} aria-hidden />
                </button>
              ))}
            </div>
            <div className="gt-actions">
              <button type="button" className="gt-btn gt-btn-primary" disabled={!toRemind.length || !!busy} onClick={() => setSheet({ kind: 'all' })} data-testid="gate-remind-all"><BellRing size={20} />{remindLabel}</button>
              {can('STAFF_CLOCK_SCAN') && <Link to="/staff/clock/scan" className="gt-btn gt-actions-scan"><ScanLine size={20} />Scan card</Link>}
            </div>
          </div>

          <div className="gt-seg gt-tabs" role="group" aria-label="Lists">
            <button type="button" aria-pressed={tab === 'wait'} onClick={() => { setTab('wait'); if (showOff) setFilter('all'); }}>{words.wait} <b className="sc-num">{model.waiting.length}</b></button>
            <button type="button" aria-pressed={tab === 'events'} onClick={() => { setTab('events'); setFeed('all'); }} data-testid="gate-tab-events">{words.events} <b className="sc-num">{model.events.length}</b></button>
            <button type="button" aria-pressed={tab === 'check'} onClick={() => { setTab('check'); setFeed('all'); }} data-testid="gate-tab-check" data-warn={model.checks.length > 0 || undefined}>Check <b className="sc-num">{model.checks.length}</b></button>
            <button type="button" aria-pressed={tab === 'off'} onClick={openOff} data-testid="gate-tab-off">Off <b className="sc-num">{model.dayOff}</b></button>
          </div>

          <section className="gt-col gt-col-wait" aria-label={showOff ? 'Day off today' : words.waitTitle}>
            <div className="gt-col-head">
              <h2>{showOff ? 'Day off today' : words.waitTitle}</h2>
              <div className="gt-chips" role="group" aria-label="Filter">
                {([['all', `All ${model.waiting.length}`], ['late', `${words.late} ${model.counts.late}`], ['soon', `${words.soon} ${model.counts.soon}`], ['later', `${words.later} ${model.counts.later}`], ['off', `Day off ${model.dayOff}`]] as Array<[Filter, string]>).map(([k, label]) => (
                  <button key={k} type="button" aria-pressed={filter === k} onClick={() => { setFilter(k); setTab(k === 'off' ? 'off' : 'wait'); }}>{label}</button>
                ))}
              </div>
            </div>
            <div className="gt-list" data-testid="gate-waiting">
              {showOff && model.off.length === 0 && <p className="gt-empty"><Check size={26} />Nobody has a day off today.</p>}
              {showOff && model.off.map((p) => (
                <div key={p.userId} className="gt-row" data-kind="off">
                  <button type="button" className="gt-row-main" onClick={() => setPerson({ id: p.userId, name: p.name })} aria-label={`${p.name}, day off. Open history`}>
                    <UserAvatar decorative userId={p.userId} name={p.name} px={44} className="gt-av" />
                    <span className="gt-row-text"><b>{p.name}</b><small>{[p.role, p.note].filter(Boolean).join(' · ')}</small></span>
                    <span className="gt-tag">Day off</span>
                  </button>
                </div>
              ))}
              {!showOff && waiting.length === 0 && <p className="gt-empty"><Check size={26} />{model.waiting.length ? 'Nobody in this group.' : words.emptyWait}</p>}
              {waiting.map((w) => {
                const done = sent.has(key(w.userId));
                return (
                  <div key={w.userId} className="gt-row" data-kind={w.kind}>
                    <button type="button" className="gt-row-main" onClick={() => setSheet({ kind: 'person', who: w })} aria-label={`${w.name}, ${w.status}. Open details`}>
                      <UserAvatar decorative userId={w.userId} name={w.name} px={44} className="gt-av" />
                      <span className="gt-row-text">
                        <b>{w.name}</b>
                        <small className="sc-num">{done ? 'Reminded just now' : [w.hours, w.own ? 'own hours' : '', w.reminders ? '' : 'no reminders'].filter(Boolean).join(' · ')}</small>
                      </span>
                      <span className="gt-tag sc-num">{w.status}</span>
                    </button>
                    {issuesBy.has(w.userId) && (() => {
                      const top = issuesBy.get(w.userId)!.issues.find((i) => i.severity !== 'info')!;
                      return <button type="button" className="qf-chip" data-sev={top.severity} onClick={() => setFixFor({ id: w.userId, name: w.name })} data-testid="gate-issue">{top.title}</button>;
                    })()}
                    {locChip(w.userId, w.name)}
                    {w.canRemind && (done
                      ? <span className="gt-sent" aria-label="Reminded"><Check size={18} /></span>
                      : <button type="button" className="gt-bell" aria-label={`Remind ${w.name} to check ${mode}`} disabled={!!busy} onClick={() => void remind([w.userId], w.userId)}><BellRing size={19} /><span>Remind</span></button>)}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="gt-col gt-col-feed" aria-label={words.eventsTitle}>
            <div className="gt-col-head">
              <h2>{feedTitle}</h2>
              {feed === 'all'
                ? <span className="gt-note sc-num">{model.events.length} so far{model.checks.length ? ` · ${model.checks.length} to check` : ''}</span>
                : <button type="button" className="gt-clear" onClick={() => setFeed('all')} data-testid="gate-feed-all">Show everyone<X size={15} /></button>}
            </div>
            <div className="gt-list">
              <div className="gt-checks" data-testid="gate-checks" data-only={feed === 'check' || undefined} hidden={feed === 'ok' || feed === 'warn'}>
                {model.checks.length === 0 && <p className="gt-empty gt-empty-check"><Check size={26} />Nothing to check.</p>}
                {model.checks.map((c) => (
                  <div key={c.recordId} className="gt-check">
                    <span className="gt-check-ico"><ShieldAlert size={20} /></span>
                    <span className="gt-row-text">
                      <b>{c.name}</b>
                      <small className="sc-num">{c.at ? `${c.at} · ` : ''}{c.reason}</small>
                    </span>
                    {can('STAFF_DEVICES_MANAGE')
                      ? <button type="button" className="gt-btn gt-btn-dark gt-btn-sm" disabled={!!busy} onClick={() => void confirmHere(c)} data-testid="gate-confirm">They were here</button>
                      : null}
                    <button type="button" className="gt-btn gt-btn-sm" onClick={() => setLook(c.recordId)} aria-label={`Look closer at ${c.name}'s check-in`} data-testid="gate-look">Look closer</button>
                  </div>
                ))}
              </div>
              <div className="gt-events" data-testid="gate-events">
                {feed !== 'check' && events.length === 0 && <p className="gt-empty">{feed === 'all' ? words.emptyEvents : 'Nobody in this group.'}</p>}
                {events.map((e, i) => (
<div key={e.userId} className="gt-event-row">
                                      <button type="button" className="gt-event" data-new={(feed === 'all' && i === 0 && e.ago <= 2) || undefined} data-warn={e.warn || undefined} onClick={() => setPerson({ id: e.userId, name: e.name })} aria-label={`${e.name}, ${e.at}, ${e.tag}. Open history`}>
                      <b className="gt-event-at sc-num">{e.at}</b>
                      <UserAvatar decorative userId={e.userId} name={e.name} px={40} className="gt-av gt-av-sm" />
                      <span className="gt-row-text">
                        <b>{e.name}</b>
                        <small>{agoText(e.ago)} · {e.card ? <><CreditCard size={13} aria-hidden /> staff card</> : 'phone'}{e.needsReview ? ' · to check' : ''}</small>
                      </span>
                      <span className="gt-tag">{e.tag}</span>
                    </button>
                    {locChip(e.userId, e.name)}
                  </div>
                ))}
              </div>
            </div>
          </section>
        </div>
      )}

      {sheet && model && (
        <div className="gt-sheet-back" onClick={() => setSheet(null)}>
          <div className="gt-sheet" role="dialog" aria-modal="true" aria-label={sheet.kind === 'all' ? 'Send reminders' : sheet.who.name} onClick={(e) => e.stopPropagation()} data-testid="gate-sheet">
            <span className="gt-sheet-grip" aria-hidden />
            <button type="button" className="gt-icon gt-sheet-close" aria-label="Close" onClick={() => setSheet(null)}><X size={20} /></button>
            {sheet.kind === 'all' ? (
              <>
                <h2>Remind {toRemind.length === 1 ? '1 person' : `${toRemind.length} people`}?</h2>
                <p>{mode === 'in' ? 'A notification asks them to check in.' : 'A notification asks them to check out.'}{model.noReminders ? ` ${model.noReminders} ${model.noReminders === 1 ? 'person has' : 'people have'} reminders off: tell them in person.` : ''}</p>
                <dl className="gt-facts sc-num">
                  <div><dt>{mode === 'in' ? 'Late now' : 'Day over'}</dt><dd data-warn>{model.waiting.filter((w) => w.kind === 'late' && toRemind.includes(w.userId)).length}</dd></div>
                  {mode === 'in' && <div><dt>Due in the next 30 min</dt><dd>{model.waiting.filter((w) => w.kind === 'soon' && toRemind.includes(w.userId)).length}</dd></div>}
                </dl>
                <button type="button" className="gt-btn gt-btn-primary" disabled={!!busy || !toRemind.length} onClick={() => void remind(toRemind, 'all')} data-testid="gate-send">{busy === 'all' ? 'Sending…' : 'Send reminders'}</button>
                <button type="button" className="gt-btn" onClick={() => setSheet(null)}>Cancel</button>
              </>
            ) : (
              <>
                <h2>{sheet.who.name}</h2>
                <p>{[sheet.who.role, sheet.who.hours, sheet.who.own ? 'own hours' : ''].filter(Boolean).join(' · ')}</p>
                <dl className="gt-facts sc-num">
                  <div><dt>Now</dt><dd data-warn={sheet.who.kind === 'late' || undefined}>{sheet.who.status}</dd></div>
                  <div><dt>Reminders</dt><dd>{sent.has(key(sheet.who.userId)) ? 'Reminded just now' : sheet.who.reminders ? 'On' : 'Off on their phone'}</dd></div>
                </dl>
                {sheet.who.canRemind && !sent.has(key(sheet.who.userId)) && (
                  <button type="button" className="gt-btn gt-btn-primary" disabled={!!busy} onClick={() => void remind([sheet.who.userId], sheet.who.userId)}><BellRing size={19} />{busy === sheet.who.userId ? 'Sending…' : 'Remind now'}</button>
                )}
                <button type="button" className="gt-btn" onClick={() => { setPerson({ id: sheet.who.userId, name: sheet.who.name }); setSheet(null); }}>Full history<ChevronRight size={18} /></button>
              </>
            )}
          </div>
        </div>
      )}

      {locOpen && (
        <div className="sc-sheet-back" onClick={() => setLocOpen(false)}>
          <aside className="sc-sheet cr-sheet" role="dialog" aria-modal="true" aria-label="Everyone's location" onClick={(e) => e.stopPropagation()} data-testid="gate-location-sheet">
            <header className="sc-sheet-head">
              <div>
                <h2>Location <span className="sc-sheet-count">{locRows.length}</span></h2>
                <p>Whose location is on right now. Tap a person to open the map.</p>
              </div>
              <button type="button" className="sc-btn sc-btn-sm" onClick={() => setLocOpen(false)} aria-label="Close"><X size={16} /></button>
            </header>
            <div className="cr-body">
              <div className="qd-chips" role="group" aria-label="Show">
                {([['all', `All ${locRows.length}`], ['live', `Live ${locCount('live')}`], ['on', `On ${locCount('on')}`], ['off', `Off ${locCount('off')}`]] as const).map(([k, label]) => (
                  <button key={k} type="button" className="qd-chip" aria-pressed={locPick === k} onClick={() => setLocPick(k)}>{label}</button>
                ))}
              </div>
              <div className="lc-list">
                {locShown.map((r) => (
                  <button key={r.userId} type="button" className="lc-row" data-state={r.location!.state} onClick={() => { setLocOpen(false); setPerson({ id: r.userId, name: r.name, tab: 'device' }); }} data-testid="gate-location-row">
                    <UserAvatar decorative userId={r.userId} name={r.name} px={40} className="gt-av gt-av-sm" />
                    <span className="gt-row-text"><b>{r.name}</b><small className="sc-num">{r.checkIn ? `In ${r.checkIn.slice(0, 5)}` : 'Not checked in'}{r.checkOut ? ` · out ${r.checkOut.slice(0, 5)}` : ''}</small></span>
                    <LocationChip status={r.location!} now={now} compact />
                    <ChevronRight size={16} aria-hidden />
                  </button>
                ))}
                {locShown.length === 0 && <p className="gt-empty">Nobody in this group.</p>}
              </div>
            </div>
          </aside>
        </div>
      )}
      {(fixFor || fixAll) && (
        <div className="sc-sheet-back" onClick={() => { setFixFor(null); setFixAll(false); }}>
          <aside className="sc-sheet cr-sheet" role="dialog" aria-modal="true" aria-label={fixFor ? `Fix ${fixFor.name}'s check-in` : 'People who need a fix'} onClick={(e) => e.stopPropagation()} data-testid="gate-fix-sheet">
            <header className="sc-sheet-head">
              <div>
                <h2>{fixFor ? fixFor.name : <>Need a fix <span className="sc-sheet-count">{issuesBy.size}</span></>}</h2>
                <p>{fixFor ? 'What stops them, and how to fix it now.' : 'Everyone with something that stops them checking in, or that the office should sort out.'}</p>
              </div>
              <button type="button" className="sc-btn sc-btn-sm" onClick={() => { setFixFor(null); setFixAll(false); }} aria-label="Close"><X size={16} /></button>
            </header>
            <div className="cr-body">
              {(fixFor ? [[fixFor.id, issuesBy.get(fixFor.id)] as const] : [...issuesBy.entries()]).map(([id, entry]) => entry ? (
                <section key={id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {!fixFor && (
                    <button type="button" className="gt-clear" style={{ alignSelf: 'flex-start' }} onClick={() => setPerson({ id, name: entry.name })}>{entry.name}</button>
                  )}
                  <IssueList issues={entry.issues} hideInfo={!fixFor} ctx={{
                    person: { id, name: entry.name }, link: ov?.link ?? null, onChanged: () => void load(),
                    onLookCloser: (rid) => setLook(rid), onAskLocation: (p) => setAskFor(p),
                  }} />
                </section>
              ) : <p key={id} className="gt-empty">Nothing to fix now.</p>)}
              {!fixFor && issuesBy.size === 0 && <p className="gt-empty"><Check size={22} /> Nobody has a problem right now.</p>}
            </div>
          </aside>
        </div>
      )}
      {look != null && <CheckReviewSheet key={look} recordId={look} onClose={() => setLook(null)} onDecided={() => void load()} />}
      {askFor && <AskLocationDialog person={askFor} locationOff={!!askFor.off} automatic={!!askFor.auto} onClose={() => setAskFor(null)} onSent={() => void load()} />}

      {person && (
        <StaffHistoryModal key={`${person.id}:${person.tab ?? ''}`} personId={person.id} name={person.name} initialTab={person.tab}
          list={model ? [...model.waiting, ...model.events, ...model.off].map((p) => ({ id: p.userId, name: p.name })).filter((p, i, a) => a.findIndex((x) => x.id === p.id) === i) : []}
          onNav={(p) => setPerson({ id: p.id, name: p.name })} onClose={() => setPerson(null)} onChanged={() => void load()} />
      )}
    </div>
  );
};

export default StaffClockGate;
