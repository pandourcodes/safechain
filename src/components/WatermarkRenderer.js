// src/components/WatermarkRenderer.js
// Stamps the device's IP address, tiled at low opacity, over a photo.
// It draws the photo + text in an off-screen view and saves that view as a JPEG.
// Mounted once at the root of the app (see App.js).
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Image, StyleSheet } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import { evidenceEngine } from '../services/EvidenceEngine';

const RENDER_W = 320; // layout width in dp (output is scaled to the real photo size)
const ROW_H = 34;
const wait = (ms) => new Promise((res) => setTimeout(res, ms));

export default function WatermarkRenderer() {
  const [job, setJob] = useState(null);
  const viewRef = useRef(null);
  const finishRef = useRef(null);
  const chainRef = useRef(Promise.resolve());

  useEffect(() => {
    // One photo at a time; each job is given up on after 10 s.
    evidenceEngine.bindWatermarker((uri, width, height, text) => {
      const run = chainRef.current.then(
        () =>
          new Promise((resolve) => {
            const timer = setTimeout(() => {
              finishRef.current = null;
              setJob(null);
              resolve(null);
            }, 10000);
            finishRef.current = (result) => {
              clearTimeout(timer);
              finishRef.current = null;
              setJob(null);
              resolve(result);
            };
            setJob({ uri, width, height, text });
          })
      );
      chainRef.current = run.catch(() => {});
      return run;
    });
    return () => evidenceEngine.bindWatermarker(null);
  }, []);

  if (!job) return null;

  const rw = RENDER_W;
  const rh = Math.max(1, Math.round((RENDER_W * job.height) / job.width));
  const big = Math.max(rw, rh) * 1.6;
  const rows = Math.ceil(big / ROW_H);
  const line = Array(10).fill(job.text).join('        ');

  const capture = async () => {
    try {
      await wait(150); // let the text tiles lay out
      const out = await captureRef(viewRef, {
        format: 'jpg',
        quality: 0.6,
        result: 'tmpfile',
        width: job.width,
        height: job.height,
      });
      if (finishRef.current) finishRef.current(out);
    } catch (e) {
      console.warn('[Watermark] capture failed:', e?.message || e);
      if (finishRef.current) finishRef.current(null);
    }
  };

  return (
    <View pointerEvents="none" style={styles.offscreen}>
      <View ref={viewRef} collapsable={false} style={{ width: rw, height: rh, overflow: 'hidden', backgroundColor: '#000' }}>
        <Image
          source={{ uri: job.uri }}
          style={{ width: rw, height: rh }}
          resizeMode="cover"
          fadeDuration={0}
          onLoad={capture}
          onError={() => finishRef.current && finishRef.current(null)}
        />
        <View
          style={{
            position: 'absolute',
            left: (rw - big) / 2,
            top: (rh - big) / 2,
            width: big,
            height: big,
            transform: [{ rotate: '-30deg' }],
          }}
        >
          {Array.from({ length: rows }).map((_, i) => (
            <Text key={i} numberOfLines={1} style={styles.mark}>
              {i % 2 ? `      ${line}` : line}
            </Text>
          ))}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', left: -3000, top: 0 },
  mark: {
    height: ROW_H,
    lineHeight: ROW_H,
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 1,
    color: 'rgba(255,255,255,0.30)',
    textShadowColor: 'rgba(0,0,0,0.45)',
    textShadowRadius: 2,
    textShadowOffset: { width: 0, height: 1 },
  },
});