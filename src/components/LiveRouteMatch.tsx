import React, { useEffect, useMemo, useState } from 'react';
import { Activity, Crosshair, MapPin, Navigation, RefreshCw, Signal, X } from 'lucide-react';
import { carpoolFetch } from '../utils/carpoolApi';
import { calcDistanceMeters } from '../utils/carpoolRealtime';
import type { LocationStatus } from '../utils/locationManager';

type JourneyLocation = { lat: number; lng: number; accuracyMeters: number; timestamp: number };
type JourneyParticipant = { deviceId: string; username: string; location: JourneyLocation | null; state: 'live' | 'stale' | 'disconnected' | 'unavailable'; unavailableReason?: string };
type JourneyResponse = { success: boolean; sessionId: string; destination: { name: string; lat: number; lng: number }; participants: JourneyParticipant[] };

interface LiveRouteMatchProps {
  session: any;
  deviceId: string;
  currentUser: { username?: string } | null;
  locationStatus: LocationStatus;
  onClose: () => void;
}

const MAX_FIX_AGE_MS = 60_000;

function formatDistance(meters: number) {
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(2)} km`;
}

function getValidFix(participant?: JourneyParticipant | null) {
  const fix = participant?.location;
  if (!fix || participant?.state !== 'live') return null;
  const age = Date.now() - fix.timestamp;
  if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lng) || Math.abs(fix.lat) > 90 || Math.abs(fix.lng) > 180 ||
      !Number.isFinite(fix.accuracyMeters) || fix.accuracyMeters <= 0 || fix.accuracyMeters > 50 ||
      !Number.isFinite(age) || age < 0 || age > MAX_FIX_AGE_MS) return null;
  return fix;
}

function locationLabel(participant?: JourneyParticipant | null, fix?: JourneyLocation | null) {
  if (fix) return 'Live GPS';
  const age = participant?.location ? Date.now() - participant.location.timestamp : null;
  if (participant?.state === 'stale' || (age !== null && (age < 0 || age > MAX_FIX_AGE_MS))) return 'Location is stale';
  if (participant?.state === 'disconnected') return 'Disconnected';
  if (participant?.unavailableReason === 'gps_required') return 'GPS required · approximate/manual location hidden';
  if (participant?.unavailableReason === 'gps_inactive') return 'GPS paused or degraded';
  if (participant?.unavailableReason === 'accuracy_rejected') return 'GPS accuracy exceeds 50 m';
  if (participant?.unavailableReason === 'timestamp_invalid') return 'GPS timestamp invalid';
  if (participant?.unavailableReason === 'coordinates_invalid') return 'GPS coordinates invalid';
  return 'Location unavailable';
}

function StatusDot({ live }: { live: boolean }) {
  return <span className={`relative flex h-2.5 w-2.5 shrink-0 ${live ? 'text-emerald-400' : 'text-amber-300'}`}>
    {live && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-current opacity-50" />}
    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-current" />
  </span>;
}

export const LiveRouteMatch: React.FC<LiveRouteMatchProps> = ({ session, deviceId, currentUser, locationStatus, onClose }) => {
  const [journey, setJourney] = useState<JourneyResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let hasConnected = false;
    let pollTimer: number | null = null;
    const sessionId = session?.id;
    if (!sessionId || !deviceId || session?.status !== 'accepted') {
      setJourney(null);
      setLoading(false);
      setError('This Link Up session is no longer active.');
      return;
    }

    const fetchLocations = async () => {
      if (inFlight || disposed) return;
      inFlight = true;
      try {
        const response = await carpoolFetch(`/api/carpool/linkup/session/${encodeURIComponent(sessionId)}/live-locations?deviceId=${encodeURIComponent(deviceId)}`);
        const data = await response.json() as JourneyResponse & { message?: string; code?: string };
        if (response.status === 409 && data.code === 'SESSION_INACTIVE') {
          if (!disposed) {
            setJourney(null);
            setError('This Link Up session has ended.');
            setReconnecting(false);
            if (pollTimer !== null) window.clearInterval(pollTimer);
          }
          return;
        }
        if (!response.ok || !data.success || !Array.isArray(data.participants)) throw new Error(data.message || 'Could not refresh journey locations.');
        if (disposed) return;
        setJourney(data);
        setError(null);
        setReconnecting(false);
        hasConnected = true;
      } catch (requestError: any) {
        if (disposed) return;
        setReconnecting(hasConnected);
        setError(hasConnected ? null : (requestError?.message || 'Connecting to your Link Up session…'));
      } finally {
        if (!disposed) setLoading(false);
        inFlight = false;
      }
    };

    fetchLocations();
    pollTimer = window.setInterval(fetchLocations, 5000);
    const refreshClock = window.setInterval(() => setNow(Date.now()), 1000);
    const handleOnline = () => fetchLocations();
    window.addEventListener('online', handleOnline);
    return () => {
      disposed = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
      window.clearInterval(refreshClock);
      window.removeEventListener('online', handleOnline);
    };
  }, [session?.id, session?.status, deviceId]);

  const isSender = session?.fromDeviceId === deviceId;
  const ownInitial = isSender ? session?.fromUser?.coords : session?.toUser?.coords;
  const partnerInitial = isSender ? session?.toUser?.coords : session?.fromUser?.coords;
  const ownDeviceId = deviceId;
  const partnerDeviceId = isSender ? session?.toDeviceId : session?.fromDeviceId;
  const participants = journey?.participants || [];
  const ownParticipant = participants.find((person) => person.deviceId === ownDeviceId);
  const partnerParticipant = participants.find((person) => person.deviceId === partnerDeviceId);
  const ownFix = locationStatus === 'permission_denied' ? null : getValidFix(ownParticipant);
  const partnerFix = getValidFix(partnerParticipant);
  const destination = journey?.destination || { name: 'MIT World Peace University (MIT-WPU), Kothrud, Pune', lat: 18.5178, lng: 73.8151 };

  const metrics = useMemo(() => {
    const ownToDestination = ownFix ? calcDistanceMeters(ownFix.lat, ownFix.lng, destination.lat, destination.lng) : null;
    const partnerToDestination = partnerFix ? calcDistanceMeters(partnerFix.lat, partnerFix.lng, destination.lat, destination.lng) : null;
    const between = ownFix && partnerFix ? calcDistanceMeters(ownFix.lat, ownFix.lng, partnerFix.lat, partnerFix.lng) : null;

    // Compare the two straight-line journeys at equal fractions of progress.
    // As both end at the same destination, their separation at progress t is
    // (1 - t) times the current participant separation; its journey-average is d/2.
    // 100% means zero average separation; 0% means average separation >= 3 km.
    const meanJourneySeparation = between === null ? null : between / 2;
    const alignment = meanJourneySeparation === null ? null : Math.round(Math.max(0, Math.min(100, (1 - meanJourneySeparation / 3000) * 100)));
    const progress = (fix: JourneyLocation | null, initial: { lat: number; lng: number } | null | undefined, remaining: number | null) => {
      if (!fix || !initial || remaining === null) return null;
      const startDistance = calcDistanceMeters(initial.lat, initial.lng, destination.lat, destination.lng);
      return startDistance > 0 ? Math.max(0, Math.min(1, (startDistance - remaining) / startDistance)) : 1;
    };

    return {
      ownToDestination,
      partnerToDestination,
      between,
      alignment,
      ownProgress: progress(ownFix, ownInitial, ownToDestination),
      partnerProgress: progress(partnerFix, partnerInitial, partnerToDestination)
    };
  }, [ownFix?.lat, ownFix?.lng, partnerFix?.lat, partnerFix?.lng, destination.lat, destination.lng, ownInitial?.lat, ownInitial?.lng, partnerInitial?.lat, partnerInitial?.lng]);

  const ownName = currentUser?.username || 'You';
  const partnerName = partnerParticipant?.username || (isSender ? session?.toUser?.username : session?.fromUser?.username) || 'Co-passenger';
  const staleAge = (fix?: JourneyLocation | null) => fix ? Math.max(0, Math.floor((now - fix.timestamp) / 1000)) : null;
  const ownLocationLabel = locationStatus === 'permission_denied'
    ? 'GPS permission denied'
    : ownParticipant
      ? locationLabel(ownParticipant, ownFix)
      : locationStatus === 'unavailable'
      ? 'GPS unavailable'
      : locationLabel(ownParticipant, ownFix);
  const hasAnyLive = !!ownFix || !!partnerFix;

  return (
    <div className="fixed inset-0 z-[850] flex items-end justify-center bg-slate-950/75 backdrop-blur-sm sm:items-center sm:p-5" role="dialog" aria-modal="true" aria-label="Live route match">
      <section className="relative flex max-h-[96dvh] w-full flex-col overflow-hidden rounded-t-[30px] border border-white/10 bg-[#081523] text-white shadow-[0_30px_100px_rgba(0,0,0,.6)] sm:max-h-[90vh] sm:max-w-2xl sm:rounded-[30px]">
        <div className="absolute inset-x-0 top-0 h-56 bg-gradient-to-br from-emerald-400/15 via-cyan-400/5 to-transparent pointer-events-none" />
        <header className="relative flex items-center justify-between border-b border-white/[.08] px-5 pb-4 pt-5 sm:px-7">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-emerald-300/20 bg-emerald-300/10 text-emerald-200"><Navigation className="h-5 w-5" /></div>
            <div><p className="text-[10px] font-bold uppercase tracking-[.2em] text-emerald-200/75">WayGo · Link Up</p><h2 className="mt-0.5 text-lg font-bold tracking-tight sm:text-xl">Live route match</h2></div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close journey" className="flex h-10 w-10 items-center justify-center rounded-full bg-white/[.07] text-white/70 transition hover:bg-white/15 hover:text-white"><X className="h-5 w-5" /></button>
        </header>

        <div className="relative flex-1 overflow-y-auto px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4 sm:px-7 sm:pt-6">
          <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-white/[.08] bg-white/[.035] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5"><StatusDot live={hasAnyLive && !reconnecting} /><div className="min-w-0"><p className="truncate text-xs font-semibold text-white/90">{reconnecting ? 'Reconnecting to live locations' : hasAnyLive ? 'Journey updates active' : loading ? 'Finding both GPS locations' : 'Waiting for GPS locations'}</p><p className="mt-0.5 text-[10px] text-white/45">Refreshes securely every 5 seconds</p></div></div>
            {reconnecting ? <RefreshCw className="h-4 w-4 animate-spin text-amber-200" /> : <Signal className={`h-4 w-4 ${hasAnyLive ? 'text-emerald-300' : 'text-white/30'}`} />}
          </div>

          {error && <div className="mb-4 rounded-2xl border border-amber-300/20 bg-amber-300/[.07] px-4 py-3 text-xs leading-relaxed text-amber-100">{error}</div>}

          <article className="relative overflow-hidden rounded-[26px] border border-white/10 bg-gradient-to-br from-[#12283a] to-[#0b1b2a] p-4 shadow-xl sm:p-5">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div><p className="text-[10px] font-bold uppercase tracking-[.17em] text-white/45">Estimated route alignment</p><p className="mt-1 text-[11px] text-white/45">Straight-line journey proximity estimate</p></div>
              <div className="rounded-xl border border-white/10 bg-black/15 px-2.5 py-1.5 text-[9px] font-bold tracking-wide text-white/50">NOT ROAD ROUTES</div>
            </div>
            <div className="flex items-end gap-2"><span className="text-5xl font-black tracking-[-.06em] text-white sm:text-6xl">{metrics.alignment === null ? '—' : `${metrics.alignment}%`}</span><span className="pb-1.5 text-xs font-semibold text-emerald-200/75">{metrics.alignment === null ? 'Waiting for both fixes' : metrics.alignment >= 75 ? 'Strong alignment' : metrics.alignment >= 40 ? 'Some alignment' : 'Different approaches'}</span></div>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-gradient-to-r from-cyan-300 via-emerald-300 to-lime-200 transition-[width] duration-700 ease-out" style={{ width: `${metrics.alignment ?? 0}%` }} /></div>
            <p className="mt-3 text-[10px] leading-relaxed text-white/45">Based on average separation between corresponding points on each straight-line journey. 100% means the journeys coincide; 0% means average separation is 3 km or more.</p>
          </article>

          <div className="my-4 grid grid-cols-3 gap-2.5 sm:gap-3">
            <MetricCard label="You ↔ partner" value={metrics.between === null ? '—' : formatDistance(metrics.between)} detail="Straight-line" tone="cyan" />
            <MetricCard label="Your distance" value={metrics.ownToDestination === null ? '—' : formatDistance(metrics.ownToDestination)} detail="To MIT-WPU" tone="emerald" />
            <MetricCard label="Partner distance" value={metrics.partnerToDestination === null ? '—' : formatDistance(metrics.partnerToDestination)} detail="To MIT-WPU" tone="violet" />
          </div>

          <section className="rounded-[24px] border border-white/[.09] bg-white/[.035] p-4 sm:p-5">
            <div className="mb-5 flex items-center justify-between"><div><p className="text-[10px] font-bold uppercase tracking-[.17em] text-white/45">Journey progression</p><p className="mt-1 text-xs text-white/70">Both journeys lead to the same campus</p></div><Activity className="h-4 w-4 text-cyan-200/70" /></div>
            <div className="relative mb-3 ml-3 border-l border-dashed border-white/15 pl-4">
              <JourneyLane name={ownName} color="emerald" progress={metrics.ownProgress} fix={ownFix} label={ownLocationLabel} age={staleAge(ownFix)} distance={metrics.ownToDestination} />
              <div className="my-4 border-t border-white/[.07]" />
              <JourneyLane name={partnerName} color="cyan" progress={metrics.partnerProgress} fix={partnerFix} label={locationLabel(partnerParticipant, partnerFix)} age={staleAge(partnerFix)} distance={metrics.partnerToDestination} />
            </div>
            <div className="flex items-center gap-3 rounded-2xl border border-rose-200/15 bg-rose-300/[.06] px-3.5 py-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-rose-300/10 text-rose-200"><MapPin className="h-4.5 w-4.5" /></div>
              <div className="min-w-0 flex-1"><p className="text-[9px] font-bold uppercase tracking-[.15em] text-rose-200/65">Shared destination</p><p className="truncate text-xs font-semibold text-white/90">{destination.name}</p></div>
              <span className="shrink-0 rounded-full bg-rose-200/10 px-2 py-1 text-[9px] font-bold text-rose-100">MIT-WPU</span>
            </div>
          </section>

          <div className="mt-4 flex gap-2 rounded-2xl border border-white/[.06] bg-white/[.025] px-3.5 py-3 text-[10px] leading-relaxed text-white/45"><Crosshair className="mt-0.5 h-3.5 w-3.5 shrink-0 text-white/40" /><p>All distances are straight-line GPS estimates, not driving distances. Alignment describes geometric proximity only and does not indicate shared roads or road-route overlap.</p></div>
        </div>
      </section>
    </div>
  );
};

function MetricCard({ label, value, detail, tone }: { label: string; value: string; detail: string; tone: 'cyan' | 'emerald' | 'violet' }) {
  const styles = { cyan: 'text-cyan-100 border-cyan-200/10', emerald: 'text-emerald-100 border-emerald-200/10', violet: 'text-violet-100 border-violet-200/10' };
  return <div className={`min-w-0 rounded-2xl border bg-white/[.035] px-2.5 py-3 sm:px-3.5 ${styles[tone]}`}><p className="truncate text-[9px] font-semibold text-white/45 sm:text-[10px]">{label}</p><p className="mt-1 text-[15px] font-extrabold tracking-tight sm:text-lg">{value}</p><p className="mt-0.5 truncate text-[9px] text-white/35">{detail}</p></div>;
}

function JourneyLane({ name, color, progress, fix, label, age, distance }: { name: string; color: 'emerald' | 'cyan'; progress: number | null; fix: JourneyLocation | null; label: string; age: number | null; distance: number | null }) {
  const palette = color === 'emerald' ? { text: 'text-emerald-200', fill: 'bg-emerald-300', border: 'border-emerald-200/20', ring: 'ring-emerald-200/20' } : { text: 'text-cyan-200', fill: 'bg-cyan-300', border: 'border-cyan-200/20', ring: 'ring-cyan-200/20' };
  return <div className="relative py-1">
    <div className="mb-2 flex items-center justify-between gap-2"><div className="flex min-w-0 items-center gap-2"><span className={`h-2 w-2 rounded-full ${palette.fill}`} /><span className="truncate text-xs font-bold text-white/90">{name}</span><span className={`truncate text-[9px] ${palette.text}`}>{label}</span></div><span className="shrink-0 text-[10px] font-semibold text-white/50">{distance === null ? '—' : formatDistance(distance)}</span></div>
    <div className={`relative ml-0.5 h-10 rounded-xl border ${palette.border} bg-black/15`}>
      <div className="absolute left-3 right-3 top-1/2 h-px -translate-y-1/2 bg-gradient-to-r from-white/15 via-white/10 to-rose-200/45" />
      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-[8px] font-semibold text-white/30">START</div>
      <div className="absolute right-3 top-1/2 -translate-y-1/2 text-[8px] font-semibold text-rose-100/45">CAMPUS</div>
      <div className={`absolute top-1/2 z-10 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border ${palette.border} ${palette.fill} text-[8px] font-black text-[#092033] shadow-lg ring-4 ${palette.ring} transition-[left] duration-1000 ease-out`} style={{ left: `calc(12px + ${(progress ?? 0) * 100}% - ${(progress ?? 0) * 24}px)` }} title={fix ? `GPS fix ±${Math.round(fix.accuracyMeters)} m` : label}>{name.slice(0, 1).toUpperCase()}</div>
      {!fix && <div className="absolute inset-0 rounded-xl bg-slate-950/35" />}
    </div>
    <div className="mt-1 flex justify-between pl-0.5 text-[9px] text-white/35"><span>{fix && age !== null ? `Updated ${age}s ago · ±${Math.round(fix.accuracyMeters)} m` : 'Waiting for a valid GPS fix'}</span><span>{progress === null ? '—' : `${Math.round(progress * 100)}% from session start`}</span></div>
  </div>;
}
