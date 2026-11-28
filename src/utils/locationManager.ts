export type LocationSource = 'gps' | 'ip' | 'manual' | 'default';
export type LocationStatus = 'acquiring' | 'active' | 'degraded' | 'unavailable' | 'permission_denied';

export interface ManagedLocation {
  lat: number;
  lng: number;
  accuracy: number;
  timestamp: number;
  source: 'gps';
}

export interface LocationState {
  status: LocationStatus;
  fix?: ManagedLocation;
  error?: GeolocationPositionError['code'];
}

const validCoordinates = (lat: number, lng: number) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
const MAX_FIX_AGE_MS = 60_000;
const MAX_ACCURACY_METERS = 5_000;
const MAX_TRUSTED_ACCURACY_METERS = 50;
const ACQUISITION_TIMEOUT_MS = 25_000;
const MAX_CREDIBLE_SPEED_MPS = 55;
const MAX_ASSUMED_SPEED_MPS = 45;

interface RawFix extends ManagedLocation {
  speed: number | null;
  heading: number | null;
}

export class BrowserLocationManager {
  private watchId: number | null = null;
  private permissionStatus: PermissionStatus | null = null;
  private lastFix: ManagedLocation | null = null;
  private rawFix: RawFix | null = null;
  private jumpCandidate: RawFix | null = null;
  private jumpCandidateCount = 0;
  private callbacks = new Set<(state: LocationState) => void>();
  private started = false;
  private freshnessTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private watchGeneration = 0;

  subscribe(callback: (state: LocationState) => void) {
    this.callbacks.add(callback);
    return () => this.callbacks.delete(callback);
  }

  start() {
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    document.addEventListener('visibilitychange', this.handleVisibility);
    window.addEventListener('online', this.handleOnline);
    this.emit({ status: 'acquiring' });
    if (!navigator.geolocation) {
      this.emit({ status: 'unavailable' });
      return;
    }
    if (navigator.permissions?.query) {
      navigator.permissions.query({ name: 'geolocation' }).then((permission) => {
        if (!this.started || generation !== this.generation) return;
        this.permissionStatus = permission;
        permission.addEventListener('change', this.handlePermissionChange);
        if (permission.state === 'denied') this.stopWatch('permission_denied');
        else this.startWatch();
      }).catch(() => this.startWatch());
    } else {
      this.startWatch();
    }
  }

  refresh() {
    if (!this.started) {
      this.start();
      return;
    }
    if (!navigator.geolocation) {
      this.emit({ status: 'unavailable' });
      return;
    }
    this.stopWatch();
    this.emit({ status: 'acquiring', fix: this.getFreshFix() || undefined });
    this.startWatch(true);
  }

  stop() {
    this.started = false;
    this.generation += 1;
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('online', this.handleOnline);
    this.permissionStatus?.removeEventListener('change', this.handlePermissionChange);
    this.permissionStatus = null;
    this.stopWatch();
    if (this.freshnessTimer) clearTimeout(this.freshnessTimer);
    this.freshnessTimer = null;
    this.clearRetry();
  }

  getFreshFix(maxAgeMs = MAX_FIX_AGE_MS) {
    return this.lastFix && this.lastFix.accuracy <= MAX_TRUSTED_ACCURACY_METERS &&
      Date.now() >= this.lastFix.timestamp && Date.now() - this.lastFix.timestamp <= maxAgeMs
      ? this.lastFix
      : null;
  }

  private emit(state: LocationState) {
    this.callbacks.forEach((callback) => callback(state));
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private stopWatch(status?: LocationStatus) {
    this.watchGeneration += 1;
    if (this.watchId !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (status) this.emit({ status, error: status === 'permission_denied' ? 1 : undefined });
  }

  private startWatch(forceFresh = false) {
    if (!this.started || this.watchId !== null || !navigator.geolocation || document.visibilityState === 'hidden') return;
    if (this.permissionStatus?.state === 'denied') {
      this.emit({ status: 'permission_denied', error: 1 });
      return;
    }
    this.clearRetry();
    const generation = this.generation;
    const watchGeneration = ++this.watchGeneration;
    this.watchId = navigator.geolocation.watchPosition(
      (position) => {
        if (!this.started || generation !== this.generation || watchGeneration !== this.watchGeneration) return;
        const { latitude: lat, longitude: lng, accuracy, speed, heading } = position.coords;
        const timestamp = position.timestamp;
        const now = Date.now();
        if (!validCoordinates(lat, lng) || !Number.isFinite(accuracy) || accuracy <= 0 || accuracy > MAX_ACCURACY_METERS ||
            !Number.isFinite(timestamp) || timestamp > now + 5_000 || now - timestamp > MAX_FIX_AGE_MS) return;
        const candidate: RawFix = {
          lat, lng, accuracy, timestamp,
          speed: Number.isFinite(speed) && speed! >= 0 && speed! <= MAX_CREDIBLE_SPEED_MPS ? speed : null,
          heading: Number.isFinite(heading) && heading! >= 0 && heading! < 360 ? heading : null,
          source: 'gps'
        };
        if (accuracy > MAX_TRUSTED_ACCURACY_METERS) {
          // Keep coarse readings out of the trusted fix stream and do not use them as jump anchors.
          this.jumpCandidate = null;
          this.jumpCandidateCount = 0;
          this.emit({ status: 'degraded' });
          return;
        }
        const previousRaw = this.rawFix;
        if (previousRaw && timestamp <= previousRaw.timestamp) return;
        if (previousRaw && this.isFresh(previousRaw)) {
          const elapsed = (timestamp - previousRaw.timestamp) / 1000;
          const meters = this.distance(previousRaw.lat, previousRaw.lng, lat, lng);
          // Accuracy can relax the check only by a bounded amount. A credible speed reading
          // permits faster vehicle travel; missing speed uses a conservative 18 m/s allowance.
          const uncertaintyAllowance = Math.min(20, (Math.min(previousRaw.accuracy, 50) + accuracy) * 0.5);
          const reportedSpeed = Math.max(previousRaw.speed ?? 0, candidate.speed ?? 0);
          const allowedSpeed = reportedSpeed > 0
            ? Math.min(MAX_ASSUMED_SPEED_MPS, Math.max(18, reportedSpeed + 8))
            : 18;
          const plausibleMeters = 15 + elapsed * allowedSpeed;
          if (meters > uncertaintyAllowance + plausibleMeters) {
            const jump = this.jumpCandidate;
            const consistencyRadius = Math.max(25, Math.min(60, (Math.min(jump?.accuracy ?? accuracy, 50) + accuracy) * 0.5));
            if (!jump || timestamp <= jump.timestamp || timestamp - jump.timestamp > 10_000 ||
                this.distance(jump.lat, jump.lng, lat, lng) > consistencyRadius) {
              this.jumpCandidate = candidate;
              this.jumpCandidateCount = 1;
              this.emit({ status: 'degraded', fix: this.getFreshFix() || undefined, error: 2 });
              return;
            }
            // Require three fresh, spatially consistent readings before accepting relocation.
            this.jumpCandidate = candidate;
            this.jumpCandidateCount += 1;
            if (this.jumpCandidateCount < 3) {
              this.emit({ status: 'degraded', fix: this.getFreshFix() || undefined, error: 2 });
              return;
            }
            this.jumpCandidate = null;
            this.jumpCandidateCount = 0;
          } else {
            this.jumpCandidate = null;
            this.jumpCandidateCount = 0;
          }
        } else if (previousRaw && !this.isFresh(previousRaw)) {
          // A long loss of trusted GPS starts a new acquisition sequence, not a jump rejection.
          this.rawFix = null;
          this.jumpCandidate = null;
          this.jumpCandidateCount = 0;
        }

        this.rawFix = candidate;
        const previousPublished = this.lastFix;
        const movement = previousPublished ? this.distance(previousPublished.lat, previousPublished.lng, lat, lng) : Infinity;
        const combinedAccuracy = previousPublished ? previousPublished.accuracy + accuracy : 0;
        const reportedSpeedMps = candidate.speed ?? previousRaw?.speed ?? null;
        const movementBearing = previousPublished ? this.bearing(previousPublished.lat, previousPublished.lng, lat, lng) : null;
        const headingDifference = movementBearing === null || candidate.heading === null
          ? 180
          : Math.abs(((movementBearing - candidate.heading + 540) % 360) - 180);
        const headingSupportsMovement = movement > 3 && candidate.heading !== null && headingDifference < 55;
        const stationary = !headingSupportsMovement && (reportedSpeedMps !== null
          ? reportedSpeedMps < 0.8
          : movement < Math.max(5, Math.min(12, accuracy * 0.12)));
        const jitterRadius = previousPublished ? Math.min(8, Math.max(2, Math.min(previousPublished.accuracy, accuracy) * 0.08)) : 0;
        const improvement = !previousPublished || accuracy < previousPublished.accuracy * 0.8;

        // Retain a strong existing fix when a near-simultaneous reading is materially worse.
        // Once that fix ages out, publish the fresh raw reading rather than an old position.
        const ageMs = previousPublished ? timestamp - previousPublished.timestamp : Infinity;
        const shouldKeepPublished = previousPublished && ageMs < 15_000 && accuracy > previousPublished.accuracy * 1.5 &&
          movement <= Math.max(combinedAccuracy, 20) && this.isFresh(previousPublished);
        if (shouldKeepPublished && !improvement) {
          this.scheduleFreshness();
          return;
        }

        let filteredLat = lat;
        let filteredLng = lng;
        const holdStationaryJitter = previousPublished && this.isFresh(previousPublished) && stationary && movement <= jitterRadius && !improvement;
        if (holdStationaryJitter) {
          filteredLat = previousPublished.lat;
          filteredLng = previousPublished.lng;
        }
        // A held coordinate retains its source timestamp and increases its radius by the offset.
        // Moving fixes publish immediately without interpolation.
        const heldOffset = holdStationaryJitter ? movement : 0;
        const publishedAccuracy = Math.ceil(accuracy + heldOffset);
        if (publishedAccuracy > MAX_TRUSTED_ACCURACY_METERS) {
          this.emit({ status: 'degraded' });
          return;
        }
        this.lastFix = {
          lat: filteredLat,
          lng: filteredLng,
          accuracy: publishedAccuracy,
          timestamp: holdStationaryJitter ? previousPublished.timestamp : timestamp,
          source: 'gps'
        };
        this.scheduleFreshness();
        if (this.isFresh(this.lastFix)) {
          this.emit({ status: 'active', fix: this.lastFix });
        } else {
          this.emit({ status: 'degraded' });
        }
      },
      (error) => {
        if (!this.started || generation !== this.generation || watchGeneration !== this.watchGeneration) return;
        this.stopWatch();
        const status: LocationStatus = error.code === 1 ? 'permission_denied' : 'unavailable';
        this.emit({ status, fix: this.getFreshFix() || undefined, error: error.code });
        if (error.code !== 1 && this.started) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.startWatch(true);
          }, error.code === 3 ? 5_000 : 10_000);
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: ACQUISITION_TIMEOUT_MS }
    );
  }

  private isFresh(fix: ManagedLocation) {
    const age = Date.now() - fix.timestamp;
    return age >= 0 && age <= MAX_FIX_AGE_MS;
  }

  private scheduleFreshness() {
    if (this.freshnessTimer) clearTimeout(this.freshnessTimer);
    const fix = this.lastFix;
    if (!fix) return;
    const remaining = Math.max(0, MAX_FIX_AGE_MS - (Date.now() - fix.timestamp));
    this.freshnessTimer = setTimeout(() => {
      this.freshnessTimer = null;
      const fresh = this.getFreshFix();
      if (!fresh) this.emit({ status: 'unavailable' });
    }, remaining);
  }

  private handlePermissionChange = () => {
    if (this.permissionStatus?.state === 'denied') this.stopWatch('permission_denied');
    else this.startWatch(true);
  };

  private handleVisibility = () => {
    if (document.visibilityState === 'hidden') this.stopWatch('degraded');
    else if (this.started) {
      this.emit({ status: 'acquiring', fix: this.getFreshFix() || undefined });
      this.startWatch(true);
    }
  };

  private handleOnline = () => {
    if (!this.started) return;
    this.stopWatch();
    this.emit({ status: 'acquiring', fix: this.getFreshFix() || undefined });
    this.startWatch(true);
  };

  private distance(lat1: number, lng1: number, lat2: number, lng2: number) {
    const r = 6_371_000;
    const rad = (value: number) => value * Math.PI / 180;
    const dLat = rad(lat2 - lat1);
    const dLng = rad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  private bearing(lat1: number, lng1: number, lat2: number, lng2: number) {
    const rad = (value: number) => value * Math.PI / 180;
    const y = Math.sin(rad(lng2 - lng1)) * Math.cos(rad(lat2));
    const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lng2 - lng1));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
}
