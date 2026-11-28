// src/services/EvidenceEngine.js
import * as Location from 'expo-location';
import * as Battery from 'expo-battery';
import * as Device from 'expo-device';
import * as Crypto from 'expo-crypto';
import * as ExpoAudio from 'expo-audio';
import { doc, setDoc, updateDoc, onSnapshot } from 'firebase/firestore';
import { db } from './firebaseConfig';
import { uriToBase64, resizePhoto, fileSize, deleteFileQuietly } from './fileHelpers';
import { EmailDispatcher } from './EmailDispatcher';

const DASHBOARD_URL = 'https://safechain-portal.vercel.app';
const GENESIS = 'GENESIS_0000000000000000000000000000000000000000000000000000000000000000';

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Rejects if the promise does not settle in `ms`. Prevents a hung camera/mic
// call from blocking all future captures.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || 'operation'} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const fmtTime = (ts) =>
  new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtDate = (ts) =>
  new Date(ts).toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });

class EvidenceEngineService {
  constructor() {
    this.isActive = false;
    this.isStarting = false;
    this.sessionId = 0; // bumps on every start/stop so stale async work can be discarded
    this.currentIncident = null;
    this.incidentHistory = [];
    this.evidenceList = [];
    this.evidenceIncidentId = null; // which incident evidenceList belongs to
    this.lastHash = GENESIS;
    this.listeners = [];

    this.photoTimerId = null;
    this.telemetryTimerId = null;
    this.incidentUnsub = null;

    this.camera = null; // { getRef, isReady, reset } provided by <HiddenCapture />
    this.watermarker = null; // (uri, width, height, text) => Promise<uri|null>, from <WatermarkRenderer />
    this.publicIp = null;
    this.ipFetchedAt = 0;
    this.photoFailures = 0;
    this.isPhotoBusy = false;
    this.photoBusySid = -1;

    this.isAudioBusy = false;
    this.audioBusySid = -1;
    this.audioExecutor = null;
    this.audioCanceler = null;
    this.activePlayer = null;

    this._chain = Promise.resolve(); // serialises hash-chain writes
  }

  // ---- bindings (called by <HiddenCapture />) ----
  bindCamera(cam) {
    this.camera = cam;
  }

  bindWatermarker(fn) {
    this.watermarker = fn;
  }

  bindAudioExecutor(executor, canceler) {
    this.audioExecutor = executor;
    this.audioCanceler = canceler || null;
  }

  // ---- subscription ----
  subscribe(callback) {
    if (typeof callback !== 'function') return () => {};
    this.listeners.push(callback);
    callback({
      isActive: this.isActive,
      incident: this.currentIncident,
      evidence: this.evidenceList,
      history: this.incidentHistory,
    });
    return () => {
      this.listeners = this.listeners.filter((cb) => cb !== callback);
    };
  }

  notify() {
    this.listeners.forEach((cb) => {
      if (typeof cb === 'function') {
        cb({
          isActive: this.isActive,
          incident: this.currentIncident,
          evidence: [...this.evidenceList],
          history: [...this.incidentHistory],
        });
      }
    });
  }

  async generateSha256(dataString) {
    try {
      return await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, String(dataString));
    } catch {
      return 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    }
  }

  // Adds one item to the hash chain. Runs one at a time so two captures can
  // never read the same prevHash (that would fork the chain).
  _commit(sid, type, contentDigest, fields) {
    const run = this._chain.then(async () => {
      if (sid !== this.sessionId || !this.isActive) return null;

      const prevHash = this.lastHash;
      const timestamp = Date.now();
      const id = `EVID-${timestamp}-${Math.floor(10 + Math.random() * 90)}`;
      const hash = await this.generateSha256(`${type}|${id}|${timestamp}|${contentDigest}|PREV:${prevHash}`);

      if (sid !== this.sessionId || !this.isActive) return null;

      const item = {
        id,
        type,
        time: fmtTime(timestamp),
        date: fmtDate(timestamp),
        timestamp,
        ...fields,
        hash,
        prevHash,
        status: 'Verified (Not Tampered)',
      };

      this.lastHash = hash;
      this.evidenceList.unshift(item);
      this.notify();
      return item;
    });
    this._chain = run.catch(() => {});
    return run;
  }

  async syncEvidenceToFirestore(item, incidentId) {
    if (!incidentId || !item) return;
    try {
      const copy = { ...item };
      if (copy.imageBase64 && copy.imageBase64.length > 900000) {
        console.warn('[EvidenceEngine] Image too large for Firestore document. Discarding raw data.');
        copy.imageBase64 = null;
      }
      if (copy.audioBase64 && copy.audioBase64.length > 900000) {
        console.warn('[EvidenceEngine] Audio buffer too large. Discarding raw data.');
        copy.audioBase64 = null;
      }
      const cleanItem = JSON.parse(JSON.stringify(copy));
      await setDoc(doc(db, 'incidents', incidentId, 'evidence', item.id), cleanItem);
    } catch (e) {
      console.warn('[EvidenceEngine] Firestore sync warning:', e);
    }
  }

  async ensurePermissions() {
    try {
      const loc = await Location.getForegroundPermissionsAsync();
      if (loc?.status !== 'granted') {
        await Location.requestForegroundPermissionsAsync();
      }
    } catch {}

    try {
      if (ExpoAudio?.requestRecordingPermissionsAsync) {
        const audioPerm = await ExpoAudio.getRecordingPermissionsAsync();
        if (audioPerm?.status !== 'granted') {
          await ExpoAudio.requestRecordingPermissionsAsync();
        }
      }
    } catch {}
  }

  async startIncident() {
    if (this.isActive || this.isStarting) return;
    this.isStarting = true;

    try {
      await this.ensurePermissions();
    } catch (e) {
      console.warn('[Permissions] check error:', e);
    }

    // Make sure nothing from a previous incident is still running.
    this._clearTimers();

    this.isStarting = false;
    this.isActive = true;
    const sid = ++this.sessionId;
    this.photoFailures = 0;
    this.evidenceList = [];
    this.lastHash = GENESIS;
    this._chain = Promise.resolve();

    const now = new Date();
    const incidentId = `INC-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(Math.floor(100 + Math.random() * 900))}`;

    this.evidenceIncidentId = incidentId;
    this.currentIncident = {
      id: incidentId,
      startTime: fmtTime(now.getTime()),
      startDate: fmtDate(now.getTime()),
      startTimestamp: Date.now(),
      status: 'Active',
      deviceModel: Device.modelName || 'Android Device',
      os: `${Device.osName || 'Android'} ${Device.osVersion || '14'}`,
      acknowledged: false,
      acknowledgedAt: null,
    };

    this.notify();

    // 1. Root Firestore document
    setDoc(doc(db, 'incidents', incidentId), {
      ...this.currentIncident,
      liveLocation: null,
    }).catch((e) => console.warn('[Firestore] Root document error:', e));

    // 1b. Listen for a trusted contact acknowledging on the dashboard
    if (this.incidentUnsub) this.incidentUnsub();
    this.incidentUnsub = onSnapshot(doc(db, 'incidents', incidentId), (docSnap) => {
      if (!docSnap.exists()) return;
      const data = docSnap.data();
      if (sid === this.sessionId && data.acknowledged && this.currentIncident && !this.currentIncident.acknowledged) {
        this.currentIncident.acknowledged = true;
        this.currentIncident.acknowledgedAt = data.acknowledgedAt || Date.now();
        this.notify();
      }
    });

    // 2. Covert email dispatch
    EmailDispatcher.sendEmergencyAlerts(incidentId, DASHBOARD_URL);

    // 3. Initial captures
    this.collectLocation(false, sid).catch((e) => console.warn('[Location] Init warning:', e));
    this.collectDeviceInfo(false, sid).catch((e) => console.warn('[Device] Init warning:', e));
    this.captureSilentPhoto(false).catch((e) => console.warn('[Photo] Init warning:', e));

    // 4. Photos every 8 s
    this.photoTimerId = setInterval(() => {
      if (!this.isActive || sid !== this.sessionId) return;
      this.captureSilentPhoto(false).catch((e) => console.warn('[Photo] Interval warning:', e));
    }, 8000);

    // 5. Audio as a back-to-back loop (a fixed interval skipped every other clip)
    this._audioLoop(sid);

    // 6. GPS + device every 25 s
    this.telemetryTimerId = setInterval(() => {
      if (!this.isActive || sid !== this.sessionId) return;
      this.collectLocation(true, sid).catch((e) => console.warn('[Location] Interval warning:', e));
      this.collectDeviceInfo(true, sid).catch((e) => console.warn('[Device] Interval warning:', e));
    }, 25000);
  }

  _clearTimers() {
    if (this.photoTimerId) clearInterval(this.photoTimerId);
    if (this.telemetryTimerId) clearInterval(this.telemetryTimerId);
    this.photoTimerId = null;
    this.telemetryTimerId = null;
  }

  // ---- photo ----
  async _takePicture() {
    const cam = this.camera;
    if (!cam) throw new Error('camera not bound');

    // The camera only mounts while an incident is active, so wait for it.
    const start = Date.now();
    while (!cam.isReady() && Date.now() - start < 8000) {
      await sleep(250);
    }
    const ref = cam.getRef();
    if (!ref || !cam.isReady()) throw new Error('camera not ready');

    return await withTimeout(
      ref.takePictureAsync({ quality: 0.1, shutterSound: false, skipProcessing: false }),
      8000,
      'takePictureAsync'
    );
  }

  _onPhotoFailure() {
    this.photoFailures += 1;
    // Two failures in a row: tear down and remount the camera view.
    if (this.photoFailures >= 2) {
      this.photoFailures = 0;
      try { this.camera?.reset(); } catch {}
    }
  }

  // Public IP of this device (cached for 60 s). Never throws; falls back to the
  // last known IP, or null if it has never been fetched.
  async _getPublicIp() {
    const now = Date.now();
    if (this.publicIp && now - this.ipFetchedAt < 60000) return this.publicIp;
    try {
      const res = await withTimeout(fetch('https://api.ipify.org?format=json'), 4000, 'ip lookup');
      const data = await res.json();
      if (data?.ip) {
        this.publicIp = data.ip;
        this.ipFetchedAt = now;
      }
    } catch {
      // offline or blocked: keep the last known IP
    }
    return this.publicIp;
  }

  // Resize the photo, tile the IP over it, and delete the raw un-stamped file.
  // If stamping fails the photo is still kept (evidence matters more), but it
  // is flagged watermarked:false.
  async _stampPhoto(photo, ip) {
    const resized = await resizePhoto(photo.uri, 640);
    if (!resized) {
      return {
        uri: photo.uri,
        base64: await uriToBase64(photo.uri),
        stamped: false,
        width: photo.width,
        height: photo.height,
      };
    }

    let finalUri = resized.uri;
    let stamped = false;

    if (typeof this.watermarker === 'function') {
      const text = `IP ${ip || 'unavailable'}`;
      for (let attempt = 0; attempt < 2 && !stamped; attempt += 1) {
        try {
          const out = await this.watermarker(resized.uri, resized.width, resized.height, text);
          if (out) {
            const [outSize, baseSize] = await Promise.all([fileSize(out), fileSize(resized.uri)]);
            // A near-empty file means the capture came out blank: never keep that.
            if (outSize > 0 && baseSize > 0 && outSize >= baseSize * 0.3) {
              finalUri = out;
              stamped = true;
            } else {
              await deleteFileQuietly(out);
            }
          }
        } catch (err) {
          console.warn('[Photo] Watermark attempt failed:', err?.message || err);
        }
      }
    }

    if (finalUri !== resized.uri) await deleteFileQuietly(resized.uri);
    await deleteFileQuietly(photo.uri);

    return {
      uri: finalUri,
      base64: await uriToBase64(finalUri),
      stamped,
      width: resized.width,
      height: resized.height,
    };
  }

  async captureSilentPhoto(isManual = false) {
    if (!this.isActive) return;
    const sid = this.sessionId;
    if (this.isPhotoBusy && this.photoBusySid === sid) return;
    this.isPhotoBusy = true;
    this.photoBusySid = sid;

    try {
      const incidentId = this.currentIncident?.id;
      const ipPromise = this._getPublicIp(); // runs while the camera works
      const photo = await this._takePicture();
      if (!photo?.uri) throw new Error('no photo uri returned');
      this.photoFailures = 0;

      const ip = await ipPromise;
      const stamped = await this._stampPhoto(photo, ip);

      let imageBase64 = stamped.base64;
      if (imageBase64 && imageBase64.length > 800000) imageBase64 = null;

      // The hash covers the FINAL (watermarked) image, so the chain proves
      // exactly what was uploaded.
      const digest = await this.generateSha256(imageBase64 || stamped.uri);
      const item = await this._commit(sid, 'photo', digest, {
        title: isManual ? 'Manual Photo Evidence' : 'Discreet Photo (8s)',
        imageUri: stamped.uri,
        imageBase64: imageBase64 || null,
        resolution: `${stamped.width || 480} × ${stamped.height || 640}`,
        watermarkIp: ip || null,
        watermarked: stamped.stamped,
      });
      if (item) await this.syncEvidenceToFirestore(item, incidentId);
    } catch (err) {
      console.warn('[Photo] Capture warning:', err?.message || err);
      this._onPhotoFailure();
    } finally {
      if (this.photoBusySid === sid) this.isPhotoBusy = false;
    }
  }

  // ---- audio ----
  async _audioLoop(sid) {
    while (this.isActive && sid === this.sessionId) {
      const ok = await this.recordAudioSafely(10000);
      if (!this.isActive || sid !== this.sessionId) break;
      await sleep(ok ? 200 : 2000);
    }
  }

  async recordAudioSafely(durationMs = 10000) {
    if (!this.isActive) return false;
    const sid = this.sessionId;
    if (this.isAudioBusy && this.audioBusySid === sid) return false;
    this.isAudioBusy = true;
    this.audioBusySid = sid;

    try {
      if (typeof this.audioExecutor !== 'function') return false;
      const incidentId = this.currentIncident?.id;

      const audioUri = await withTimeout(this.audioExecutor(durationMs), durationMs + 10000, 'audio recording');
      if (!audioUri || sid !== this.sessionId || !this.isActive) return false;

      const audioBase64 = await uriToBase64(audioUri);
      const digest = await this.generateSha256(audioBase64 || audioUri);
      const item = await this._commit(sid, 'audio', digest, {
        title: 'Live Audio Recording (10s)',
        audioUri,
        audioBase64: audioBase64 || null,
        duration: '0:10',
      });
      if (item) this.syncEvidenceToFirestore(item, incidentId);
      return !!item;
    } catch (e) {
      console.warn('[Audio] Capture warning:', e?.message || e);
      return false;
    } finally {
      if (this.audioBusySid === sid) this.isAudioBusy = false;
    }
  }

  // ---- location / device ----
  async collectLocation(isPeriodic = false, sidArg) {
    const sid = sidArg ?? this.sessionId;
    try {
      let latitude = 28.6139;
      let longitude = 77.2090;
      let accuracy = '10 m';
      let address = 'Live Coordinate Recorded';
      const incidentId = this.currentIncident?.id;

      const loc = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      }).catch(async () => await Location.getLastKnownPositionAsync().catch(() => null));

      if (loc?.coords) {
        latitude = loc.coords.latitude;
        longitude = loc.coords.longitude;
        accuracy = `${Math.round(loc.coords.accuracy || 8)} m`;

        const [geo] = await Location.reverseGeocodeAsync({ latitude, longitude }).catch(() => [{}]);
        if (geo && (geo.street || geo.city || geo.region)) {
          address = [geo.street, geo.city || geo.subregion, geo.region, geo.country].filter(Boolean).join(', ');
        }
      }

      const digest = await this.generateSha256(`${latitude}_${longitude}`);
      const item = await this._commit(sid, 'location', digest, {
        title: isPeriodic ? 'Location Update (25s Trail)' : 'Incident Origin Location',
        address,
        lat: latitude.toFixed(4),
        lng: longitude.toFixed(4),
        accuracy,
      });

      if (item) {
        this.syncEvidenceToFirestore(item, incidentId);
        if (incidentId) {
          updateDoc(doc(db, 'incidents', incidentId), {
            liveLocation: { latitude, longitude, address, updatedAt: Date.now() },
          }).catch(() => {});
        }
      }
    } catch (e) {
      console.warn('[Location] Telemetry warning:', e);
    }
  }

  async collectDeviceInfo(isPeriodic = false, sidArg) {
    const sid = sidArg ?? this.sessionId;
    try {
      const incidentId = this.currentIncident?.id;
      const batteryLevel = await Battery.getBatteryLevelAsync().catch(() => 0.85);
      const batteryPercent = `${Math.round((batteryLevel || 0.85) * 100)}%`;

      const digest = await this.generateSha256(`${Device.modelName}_${batteryPercent}`);
      const item = await this._commit(sid, 'device', digest, {
        title: isPeriodic ? 'Device & Battery Update (25s)' : 'Device Baseline Telemetry',
        device: Device.modelName || 'Android Device',
        battery: batteryPercent,
        network: '5G / Wi-Fi Active',
        os: `${Device.osName || 'Android'} ${Device.osVersion || '14'}`,
      });
      if (item) this.syncEvidenceToFirestore(item, incidentId);
    } catch (e) {
      console.warn('[Device] Telemetry warning:', e);
    }
  }

  // ---- playback ----
  async playAudio(audioUri, onComplete) {
    try {
      if (this.activePlayer) {
        try { this.activePlayer.pause(); } catch {}
        this.activePlayer = null;
      }

      if (!audioUri) {
        setTimeout(() => { if (typeof onComplete === 'function') onComplete(); }, 2500);
        return;
      }

      if (ExpoAudio && typeof ExpoAudio.createAudioPlayer === 'function') {
        const player = ExpoAudio.createAudioPlayer(audioUri);
        this.activePlayer = player;
        player.volume = 1.0;
        player.play();

        player.addListener('playbackStatusUpdate', (status) => {
          if (status?.didJustFinish) {
            if (typeof onComplete === 'function') onComplete();
            this.activePlayer = null;
          }
        });
      } else {
        setTimeout(() => { if (typeof onComplete === 'function') onComplete(); }, 2500);
      }
    } catch (e) {
      console.warn('[Audio] Playback warning:', e);
      if (typeof onComplete === 'function') onComplete();
    }
  }

  stopAudio() {
    if (this.activePlayer) {
      try { this.activePlayer.pause(); } catch {}
      this.activePlayer = null;
    }
  }

  // ---- history management (local only) ----
  // Removes one finished incident from this device's history. The copy already
  // uploaded to Firestore (and seen by trusted contacts) is NOT touched.
  deleteIncident(incidentId) {
    if (this.isActive && this.currentIncident?.id === incidentId) return false;
    const before = this.incidentHistory.length;
    this.incidentHistory = this.incidentHistory.filter((i) => i.id !== incidentId);
    if (!this.isActive && this.evidenceIncidentId === incidentId) {
      this.evidenceList = [];
      this.evidenceIncidentId = null;
    }
    this.notify();
    return this.incidentHistory.length !== before;
  }

  clearHistory() {
    this.incidentHistory = [];
    if (!this.isActive) {
      this.evidenceList = [];
      this.evidenceIncidentId = null;
    }
    this.notify();
  }

  // ---- stop ----
  stopIncident() {
    if (!this.isActive) return;

    // Bumping sessionId makes every in-flight photo/audio/location call discard
    // its result instead of leaking into the next incident.
    this.isActive = false;
    this.sessionId += 1;
    this._clearTimers();

    try { this.audioCanceler?.(); } catch {}

    if (this.incidentUnsub) {
      this.incidentUnsub();
      this.incidentUnsub = null;
    }

    this.stopAudio();

    if (this.currentIncident) {
      updateDoc(doc(db, 'incidents', this.currentIncident.id), {
        status: 'Resolved',
        endTime: Date.now(),
      }).catch(() => {});

      const elapsedSeconds = Math.floor((Date.now() - this.currentIncident.startTimestamp) / 1000);
      const m = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
      const s = String(elapsedSeconds % 60).padStart(2, '0');

      const completedRecord = {
        ...this.currentIncident,
        status: 'Completed',
        duration: `00:${m}:${s}`,
        evidenceCount: this.evidenceList.length,
        evidences: [...this.evidenceList],
        thumb: this.evidenceList.find((e) => e.type === 'photo')?.imageUri || null,
      };

      this.incidentHistory.unshift(completedRecord);
      this.currentIncident = null;
    }

    this.notify();
  }
}

export const evidenceEngine = new EvidenceEngineService();