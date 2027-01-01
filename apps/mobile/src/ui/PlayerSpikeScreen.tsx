/**
 * Dev-only player spike screen (ADR-038 Verification Plan).
 * Uses only the Player API and the engine-neutral view component.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import NativeOmpPlayerView from '../platform/torrent-engine/NativeOmpPlayerView';
import { createPlayer, getPlayerLaunchConfig } from '../platform/player';
import type { Player, PlayerEvent, PlayerSnapshot, PlayerSource } from '../platform/player';
import { colors } from './tokens';

interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReady(player: Player): Promise<PlayerSnapshot> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const snap = await player.getSnapshot();
    if (snap.state === 'ready' || snap.state === 'playing') return snap;
    if (snap.state === 'error') {
      throw new Error(`error state: ${snap.errorCode ?? ''} ${snap.errorMessage ?? ''}`);
    }
    if (Date.now() > deadline) throw new Error(`timeout state=${snap.state}`);
    await sleep(500);
  }
}

async function runScenario(player: Player, source: PlayerSource): Promise<void> {
  const steps: StepResult[] = [];
  const events: PlayerEvent[] = [];
  const unsub = player.onEvent((event) => {
    events.push(event);
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'event', event }));
  });
  const step = async (name: string, fn: () => Promise<string>): Promise<void> => {
    try {
      const detail = await fn();
      steps.push({ step: name, ok: true, detail });
      console.log('[omp-player-spike]', JSON.stringify({ phase: 'step', name, ok: true, detail }));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      steps.push({ step: name, ok: false, detail });
      console.log('[omp-player-spike]', JSON.stringify({ phase: 'step', name, ok: false, detail }));
    }
  };

  await step('capabilities', async () => {
    const caps = await player.getCapabilities();
    return JSON.stringify(caps);
  });

  await step('set-source', async () => {
    await player.setSource(source);
    return 'source set';
  });

  await step('play', async () => {
    player.play();
    return 'play requested';
  });

  await step('ready', async () => {
    const snap = await waitForReady(player);
    return `state=${snap.state} durationMs=${String(snap.durationMs)}`;
  });

  await step('play-window', async () => {
    await sleep(3000);
    const snap = await player.getSnapshot();
    return `state=${snap.state} pos=${Math.round(snap.positionMs)} dur=${String(snap.durationMs)}`;
  });

  await step('pause', async () => {
    player.pause();
    await sleep(1000);
    const snap = await player.getSnapshot();
    const paused = events.some((e) => e.type === 'paused');
    if (!paused) throw new Error(`no paused event (state=${snap.state})`);
    return `pos=${Math.round(snap.positionMs)} state=${snap.state}`;
  });

  await step('seek', async () => {
    player.seekTo(30_000);
    await sleep(2000);
    const snap = await player.getSnapshot();
    if (Math.abs(snap.positionMs - 30_000) > 3_000) {
      throw new Error(`position drift: ${Math.round(snap.positionMs)}`);
    }
    const positionEvent = events.filter((e) => e.type === 'position').length;
    return `pos=${Math.round(snap.positionMs)} positionEvents=${positionEvent}`;
  });

  await step('tracks', async () => {
    const tracks = await player.getTracks();
    const audio = tracks.filter((t) => t.kind === 'audio');
    const text = tracks.filter((t) => t.kind === 'text');
    if (audio.length > 1) {
      player.selectAudioTrack(audio[1]!.id);
      await sleep(500);
      return `audio=${audio.length} text=${text.length} selectedAudio=${audio[1]!.id}`;
    }
    return `audio=${audio.length} text=${text.length}`;
  });

  await step('text-track', async () => {
    const tracks = await player.getTracks();
    const text = tracks.filter((t) => t.kind === 'text');
    const external = text.find((t) => t.label.toLowerCase().includes('spike'));
    const chosen = external ?? text[0];
    if (chosen === undefined) return 'no text tracks';
    player.selectTextTrack(chosen.id);
    await sleep(500);
    return `selected=${chosen.label}`;
  });

  await step('resume', async () => {
    player.play();
    await sleep(2000);
    const snap = await player.getSnapshot();
    if (snap.state !== 'playing') throw new Error(`state=${snap.state}`);
    return `pos=${Math.round(snap.positionMs)}`;
  });

  await step('pause-again', async () => {
    player.pause();
    await sleep(500);
    return 'paused';
  });

  await step('stop', async () => {
    player.stop('close');
    await sleep(500);
    const snap = await player.getSnapshot();
    if (snap.state !== 'idle') throw new Error(`state after stop=${snap.state}`);
    return 'released';
  });

  unsub();
  const ok = steps.every((s) => s.ok);
  console.log('[omp-player-spike]', JSON.stringify({ phase: 'report', ok, steps, events }));
}

/**
 * Manual watch scenario: plays until the player is released, logs every
 * event and a snapshot every 2 s so focus and background pauses can be
 * triggered from outside the app (adb / another app) and read in logcat.
 */
async function runWatchScenario(player: Player, source: PlayerSource): Promise<void> {
  const unsub = player.onEvent((event) => {
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'event', event }));
  });
  try {
    const caps = await player.getCapabilities();
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'watch', capabilities: caps }));
    await player.setSource(source);
    player.play();
    const ready = await waitForReady(player);
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'watch', step: 'ready', snap: ready }));
    setInterval(() => {
      void player
        .getSnapshot()
        .then((snap) => {
          console.log('[omp-player-spike]', JSON.stringify({ phase: 'watch', snap }));
        })
        .catch(() => undefined);
    }, 2000);
  } catch (err) {
    unsub();
    throw err;
  }
}

export function PlayerSpikeScreen({ onClose }: { onClose?: () => void } = {}) {
  const [status, setStatus] = useState('starting...');
  const startedRef = useRef(false);

  const start = useCallback(async () => {
    setStatus('loading config...');
    try {
      const cfg = await getPlayerLaunchConfig();
      if (!cfg.url) {
        setStatus('no ompPlayerUrl intent extra');
        return;
      }
      const source: PlayerSource = {
        url: cfg.url,
        kind: cfg.url.includes('.m3u8') ? 'hls' : 'progressive',
        ...(cfg.tlsMode === 'pinned' && cfg.pinFingerprint
          ? { tls: { mode: 'pinned' as const, fingerprint: cfg.pinFingerprint } }
          : {}),
        ...(cfg.subtitleUrl
          ? {
              subtitles: [
                {
                  url: cfg.subtitleUrl,
                  label: cfg.subtitleLabel ?? 'Spike subtitle',
                  language: cfg.subtitleLanguage ?? 'eng',
                  mimeType: cfg.subtitleMimeType ?? 'application/x-subrip',
                },
              ],
            }
          : {}),
      };
      const player = createPlayer();
      if (cfg.scenario === 'watch') {
        setStatus('watch running - check logcat [omp-player-spike]');
        await runWatchScenario(player, source);
        return;
      }
      setStatus('running scenario...');
      await runScenario(player, source);
      player.destroy();
      setStatus('scenario done - check logcat [omp-player-spike]');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log('[omp-player-spike]', JSON.stringify({ phase: 'fatal', message }));
      setStatus(`fatal: ${message}`);
    }
  }, []);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void start();
  }, [start]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ flex: 1, backgroundColor: '#000' }}>
        <NativeOmpPlayerView active style={{ flex: 1 }} />
      </View>
      <ScrollView style={{ maxHeight: 120, padding: 8 }}>
        <Text style={{ color: colors.text, fontSize: 12 }}>{status}</Text>
      </ScrollView>
      {onClose ? (
        <Pressable onPress={onClose} style={{ padding: 12 }}>
          <Text style={{ color: colors.muted, fontSize: 12 }}>close</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
