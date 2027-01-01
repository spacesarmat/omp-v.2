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

async function waitForReady(player: Player, isCancelled: () => boolean): Promise<PlayerSnapshot> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (isCancelled()) throw new Error('cancelled');
    const snap = await player.getSnapshot();
    if (snap.state === 'ready' || snap.state === 'playing') return snap;
    if (snap.state === 'error') {
      throw new Error(`error state: ${snap.errorCode ?? ''} ${snap.errorMessage ?? ''}`);
    }
    if (Date.now() > deadline) throw new Error(`timeout state=${snap.state}`);
    await sleep(500);
  }
}

async function runScenario(
  player: Player,
  source: PlayerSource,
  isCancelled: () => boolean,
): Promise<void> {
  const steps: StepResult[] = [];
  const events: PlayerEvent[] = [];
  const unsub = player.onEvent((event) => {
    events.push(event);
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'event', event }));
  });
  const step = async (name: string, fn: () => Promise<string>): Promise<boolean> => {
    if (isCancelled()) return false;
    try {
      const detail = await fn();
      steps.push({ step: name, ok: true, detail });
      console.log('[omp-player-spike]', JSON.stringify({ phase: 'step', name, ok: true, detail }));
      return true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      steps.push({ step: name, ok: false, detail });
      console.log('[omp-player-spike]', JSON.stringify({ phase: 'step', name, ok: false, detail }));
      return true;
    }
  };
  let aborted = false;
  try {
    aborted = !(await step('capabilities', async () => {
      const caps = await player.getCapabilities();
      return JSON.stringify(caps);
    }));
    if (!aborted)
      aborted = !(await step('set-source', async () => {
        await player.setSource(source);
        return 'source set';
      }));
    if (!aborted)
      aborted = !(await step('play', async () => {
        player.play();
        return 'play requested';
      }));
    if (!aborted)
      aborted = !(await step('ready', async () => {
        const snap = await waitForReady(player, isCancelled);
        return `state=${snap.state} durationMs=${String(snap.durationMs)}`;
      }));
    if (!aborted)
      aborted = !(await step('play-window', async () => {
        await sleep(3000);
        const snap = await player.getSnapshot();
        return `state=${snap.state} pos=${Math.round(snap.positionMs)} dur=${String(snap.durationMs)}`;
      }));
    if (!aborted)
      aborted = !(await step('pause', async () => {
        player.pause();
        await sleep(1000);
        const snap = await player.getSnapshot();
        const paused = events.some((e) => e.type === 'paused');
        if (!paused) throw new Error(`no paused event (state=${snap.state})`);
        return `pos=${Math.round(snap.positionMs)} state=${snap.state}`;
      }));
    if (!aborted)
      aborted = !(await step('seek', async () => {
        player.seekTo(30_000);
        await sleep(2000);
        const snap = await player.getSnapshot();
        if (Math.abs(snap.positionMs - 30_000) > 3_000) {
          throw new Error(`position drift: ${Math.round(snap.positionMs)}`);
        }
        const positionEvent = events.filter((e) => e.type === 'position').length;
        return `pos=${Math.round(snap.positionMs)} positionEvents=${positionEvent}`;
      }));
    if (!aborted)
      aborted = !(await step('tracks', async () => {
        const tracks = await player.getTracks();
        const audio = tracks.filter((t) => t.kind === 'audio');
        const text = tracks.filter((t) => t.kind === 'text');
        if (audio.length > 1) {
          const wanted = audio[1]!;
          player.selectAudioTrack(wanted.id);
          await sleep(500);
          const after = await player.getTracks();
          const selected = after.find((t) => t.id === wanted.id)?.selected === true;
          if (!selected) throw new Error(`audio track not selected: ${wanted.id}`);
          return `audio=${audio.length} text=${text.length} selectedAudio=${wanted.id}`;
        }
        return `audio=${audio.length} text=${text.length}`;
      }));
    if (!aborted)
      aborted = !(await step('text-track', async () => {
        const tracks = await player.getTracks();
        const text = tracks.filter((t) => t.kind === 'text');
        const external = text.find((t) => t.label.toLowerCase().includes('spike'));
        const chosen = external ?? text[0];
        if (chosen === undefined) {
          if (source.subtitles && source.subtitles.length > 0) {
            throw new Error('requested external subtitle is missing');
          }
          return 'no text tracks';
        }
        player.selectTextTrack(chosen.id);
        await sleep(500);
        const after = await player.getTracks();
        const selected = after.find((t) => t.id === chosen.id)?.selected === true;
        if (!selected) throw new Error(`text track not selected: ${chosen.id}`);
        return `selected=${chosen.label}`;
      }));
    if (!aborted)
      aborted = !(await step('resume', async () => {
        player.play();
        await sleep(2000);
        const snap = await player.getSnapshot();
        if (snap.state !== 'playing') throw new Error(`state=${snap.state}`);
        return `pos=${Math.round(snap.positionMs)}`;
      }));
    if (!aborted)
      aborted = !(await step('pause-again', async () => {
        player.pause();
        await sleep(500);
        return 'paused';
      }));
    if (!aborted)
      aborted = !(await step('stop', async () => {
        player.stop('close');
        await sleep(500);
        const snap = await player.getSnapshot();
        if (snap.state !== 'idle') throw new Error(`state after stop=${snap.state}`);
        return 'released';
      }));
  } finally {
    unsub();
  }
  if (aborted || isCancelled()) return;
  const ok = steps.every((s) => s.ok);
  console.log('[omp-player-spike]', JSON.stringify({ phase: 'report', ok, steps, events }));
}

/**
 * Manual watch scenario: plays until the player is released, logs every
 * event and a snapshot every 2 s so focus and background pauses can be
 * triggered from outside the app (adb / another app) and read in logcat.
 */
async function runWatchScenario(
  player: Player,
  source: PlayerSource,
  isCancelled: () => boolean,
  addTimer: (timer: ReturnType<typeof setInterval>) => void,
  addCleanup: (cleanup: () => void) => void,
): Promise<void> {
  const unsub = player.onEvent((event) => {
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'event', event }));
  });
  let handedOff = false;
  try {
    const caps = await player.getCapabilities();
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'watch', capabilities: caps }));
    if (isCancelled()) return;
    await player.setSource(source);
    if (isCancelled()) return;
    player.play();
    const ready = await waitForReady(player, isCancelled);
    console.log('[omp-player-spike]', JSON.stringify({ phase: 'watch', step: 'ready', snap: ready }));
    if (isCancelled()) return;
    const timer = setInterval(() => {
      if (isCancelled()) return;
      void player
        .getSnapshot()
        .then((snap) => {
          console.log('[omp-player-spike]', JSON.stringify({ phase: 'watch', snap }));
        })
        .catch(() => undefined);
    }, 2000);
    addTimer(timer);
    // Keep logging events until the screen closes.
    addCleanup(unsub);
    handedOff = true;
  } finally {
    if (!handedOff) unsub();
  }
}

export function PlayerSpikeScreen({ onClose }: { onClose?: () => void } = {}) {
  const [status, setStatus] = useState('starting...');
  const startedRef = useRef(false);
  const cancelledRef = useRef(false);
  const playerRef = useRef<Player | null>(null);
  const timersRef = useRef<Set<ReturnType<typeof setInterval>>>(new Set());
  const cleanupsRef = useRef<Array<() => void>>([]);

  const start = useCallback(async () => {
    const isCancelled = () => cancelledRef.current;
    setStatus('loading config...');
    let player: Player | null = null;
    try {
      const cfg = await getPlayerLaunchConfig();
      if (isCancelled()) return;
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
      player = createPlayer();
      playerRef.current = player;
      if (cfg.scenario === 'watch') {
        setStatus('watch running - check logcat [omp-player-spike]');
        await runWatchScenario(
          player,
          source,
          isCancelled,
          (timer) => {
            timersRef.current.add(timer);
          },
          (cleanup) => {
            cleanupsRef.current.push(cleanup);
          },
        );
        return;
      }
      setStatus('running scenario...');
      await runScenario(player, source, isCancelled);
      if (isCancelled()) return;
      player.destroy();
      playerRef.current = null;
      setStatus('scenario done - check logcat [omp-player-spike]');
    } catch (err) {
      if (isCancelled()) return;
      const message = err instanceof Error ? err.message : String(err);
      console.log('[omp-player-spike]', JSON.stringify({ phase: 'fatal', message }));
      setStatus(`fatal: ${message}`);
      if (player !== null) {
        player.destroy();
        playerRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    cancelledRef.current = false;
    if (startedRef.current) return;
    startedRef.current = true;
    void start();
    return () => {
      cancelledRef.current = true;
      for (const timer of timersRef.current) clearInterval(timer);
      timersRef.current.clear();
      for (const cleanup of cleanupsRef.current) cleanup();
      cleanupsRef.current = [];
      const player = playerRef.current;
      playerRef.current = null;
      player?.destroy();
    };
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
