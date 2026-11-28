// src/components/HiddenCapture.js
// Lives at the ROOT of the app (see App.js) so the camera and microphone stay
// alive on every screen, not just the calculator. The camera is only mounted
// while an incident is active.
import React, { useEffect, useRef, useState } from 'react';
import { View, StyleSheet } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import {
  useAudioRecorder,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
} from 'expo-audio';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { evidenceEngine } from '../services/EvidenceEngine';

export default function HiddenCapture() {
  const [permission, requestPermission] = useCameraPermissions();
  const [active, setActive] = useState(false);
  const [cameraKey, setCameraKey] = useState(0);

  const cameraRef = useRef(null);
  const readyRef = useRef(false);
  const cancelRef = useRef(null);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;

  // Follow the engine's active state
  useEffect(() => {
    return evidenceEngine.subscribe(({ isActive }) => setActive(!!isActive));
  }, []);

  useEffect(() => {
    if (!active) readyRef.current = false;
  }, [active]);

  // Keep the real screen on during an incident. If the phone locks, Android
  // and iOS stop camera access and capture would silently stop.
  useEffect(() => {
    if (active) {
      activateKeepAwakeAsync('safechain-incident').catch(() => {});
    } else {
      try { deactivateKeepAwake('safechain-incident'); } catch {}
    }
    return () => {
      try { deactivateKeepAwake('safechain-incident'); } catch {}
    };
  }, [active]);

  // Ask for permissions once at app start
  useEffect(() => {
    (async () => {
      try {
        if (!permission?.granted) await requestPermission();
      } catch (e) {
        console.warn('Camera permission error:', e);
      }
      try {
        await requestRecordingPermissionsAsync();
      } catch (e) {
        console.warn('Microphone permission error:', e);
      }
    })();
  }, []);

  // Give the engine access to the camera and recorder (bound once)
  useEffect(() => {
    evidenceEngine.bindCamera({
      getRef: () => cameraRef.current,
      isReady: () => readyRef.current && !!cameraRef.current,
      reset: () => {
        readyRef.current = false;
        setCameraKey((k) => k + 1);
      },
    });

    evidenceEngine.bindAudioExecutor(
      async (durationMs = 10000) => {
        const rec = recorderRef.current;
        try {
          try {
            await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
          } catch {}
          if (rec.isRecording) await rec.stop();
          await rec.prepareToRecordAsync();
          rec.record();

          await new Promise((res) => {
            const id = setTimeout(res, durationMs);
            cancelRef.current = () => {
              clearTimeout(id);
              res();
            };
          });
          cancelRef.current = null;

          if (rec.isRecording) await rec.stop();
          return rec.uri;
        } catch (err) {
          console.warn('Audio capture warning:', err);
          try {
            if (rec.isRecording) await rec.stop();
          } catch {}
          return null;
        }
      },
      () => {
        if (cancelRef.current) cancelRef.current();
      }
    );

    return () => {
      evidenceEngine.bindCamera(null);
      evidenceEngine.bindAudioExecutor(null, null);
    };
  }, []);

  if (!active || !permission?.granted) return null;

  return (
    <View pointerEvents="none" style={styles.box}>
      <CameraView
        key={cameraKey}
        ref={cameraRef}
        style={styles.cam}
        facing="front"
        autofocus="on"
        mute={true}
        enableTorch={false}
        onCameraReady={() => {
          readyRef.current = true;
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: 80,
    height: 80,
    opacity: 0.01,
    overflow: 'hidden',
  },
  cam: { width: 80, height: 80 },
});