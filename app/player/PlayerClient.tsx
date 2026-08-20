'use client';

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import { supabase } from '../../lib/supabase';

const AUDIO_BASE = process.env.NEXT_PUBLIC_AUDIO_BASE_URL!;

function buildAudioUrl(path: string) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${AUDIO_BASE}/${path.replace(/^\/+/, '')}`;
}

type Track = {
  id: string;
  name: string;
  url: string;
  type: string;
  active: boolean;
  playlist: string;
  sort_order?: number | null;
};

const STORAGE_KEY = 'radio_state_v1';

function makePlaylistSig(list: Track[]) {
  return `${list.length}:${list.map((t) => t.id).join(',')}`;
}

function readSavedState(): any | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSavedState(state: any) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {}
}

export default function PlayerClient() {
  const searchParams = useSearchParams();
  const urlPlaylist = searchParams.get('pl');

  const [playlist, setPlaylist] = useState<string>('loja');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(true);
  const [volume, setVolume] = useState(1);

  // ============================================================
  // CONFIGURAÇÕES
  // ============================================================

  const CROSSFADE_SECONDS = 2.0;
  const FADE_STEP_MS = 60;

  // Recuperação automática
  const MAX_RECOVERY_ATTEMPTS = 3;
  const WATCHDOG_INTERVAL_MS = 5000;
  const STUCK_AFTER_MS = 12000;

  // ============================================================
  // ÁUDIO / CROSSFADE
  // ============================================================

  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);

  const activeAudioRef = useRef<0 | 1>(0);
  const crossfadeTriggeredRef = useRef(false);
  const fadeTimerRef = useRef<number | null>(null);

  // ============================================================
  // ESTADO SALVO
  // ============================================================

  const restoringRef = useRef(true);
  const restoreTimeRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef<number>(0);
  const skipLoadOnIndexChangeRef = useRef(false);

  // ============================================================
  // WATCHDOG
  // ============================================================

  const lastProgressAtRef = useRef<number>(Date.now());
  const lastKnownTimeRef = useRef<number>(0);

  // ============================================================
  // RECUPERAÇÃO
  // ============================================================

  const recoveryAttemptsRef = useRef(0);
  const recoveringRef = useRef(false);
  const recoveryTimerRef = useRef<number | null>(null);

  // usamos refs para evitar estado antigo dentro de callbacks
  const isPlayingRef = useRef(true);
  const currentIndexRef = useRef(0);
  const tracksRef = useRef<Track[]>([]);

  // ============================================================
  // WAKE LOCK
  // ============================================================

  const wakeLockRef = useRef<any | null>(null);

  // ============================================================
  // SINCRONIZA REFS
  // ============================================================

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    currentIndexRef.current = currentIndex;
  }, [currentIndex]);

  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

  // ============================================================
  // HELPERS
  // ============================================================

  function clearFadeTimer() {
    if (fadeTimerRef.current !== null) {
      window.clearInterval(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }
  }

  function clearRecoveryTimer() {
    if (recoveryTimerRef.current !== null) {
      window.clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
  }

  function setEffectiveVolumes(aVol: number, bVol: number) {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (a) {
      a.volume = Math.max(0, Math.min(1, aVol * volume));
    }

    if (b) {
      b.volume = Math.max(0, Math.min(1, bVol * volume));
    }
  }

  function getActiveAudioEl() {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return null;

    return activeAudioRef.current === 0 ? a : b;
  }

  function getInactiveAudioEl() {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return null;

    return activeAudioRef.current === 0 ? b : a;
  }

  function forceSaveNow() {
    if (restoringRef.current) return;
    if (!tracksRef.current.length) return;

    const activeEl = getActiveAudioEl();
    if (!activeEl) return;

    writeSavedState({
      playlist,
      sig: makePlaylistSig(tracksRef.current),
      index: currentIndexRef.current,
      time: activeEl.currentTime || 0,
      volume,
      isPlaying: isPlayingRef.current,
      updatedAt: Date.now(),
    });
  }

  async function requestWakeLock() {
    try {
      // @ts-ignore
      if (!('wakeLock' in navigator)) return;

      if (wakeLockRef.current) return;

      // @ts-ignore
      wakeLockRef.current = await navigator.wakeLock.request('screen');

      wakeLockRef.current.addEventListener('release', () => {
        wakeLockRef.current = null;
      });
    } catch {
      wakeLockRef.current = null;
    }
  }

  async function releaseWakeLock() {
    try {
      if (wakeLockRef.current) {
        await wakeLockRef.current.release();
        wakeLockRef.current = null;
      }
    } catch {
      wakeLockRef.current = null;
    }
  }

  // ============================================================
  // AVANÇA PARA PRÓXIMA FAIXA
  // ============================================================

  function goNextHard() {
    const list = tracksRef.current;

    if (!list.length) return;

    console.warn(
      `[RADIO] Avançando para próxima faixa. Atual: ${
        list[currentIndexRef.current]?.name || 'desconhecida'
      }`
    );

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current = false;
    recoveryAttemptsRef.current = 0;
    recoveringRef.current = false;

    setCurrentIndex((prev) => (prev + 1) % list.length);

    // IMPORTANTE:
    // erro de rede NÃO deve transformar a rádio em "pausada"
    if (!isPlayingRef.current) {
      isPlayingRef.current = true;
      setIsPlaying(true);
    }
  }

  // ============================================================
  // RECUPERAÇÃO AUTOMÁTICA
  // ============================================================

  async function recoverPlayback(reason: string) {
    if (!isPlayingRef.current) return;
    if (recoveringRef.current) return;

    const list = tracksRef.current;
    const index = currentIndexRef.current;
    const track = list[index];

    if (!list.length || !track?.url) return;

    const activeEl = getActiveAudioEl();
    if (!activeEl) return;

    recoveringRef.current = true;
    clearRecoveryTimer();

    recoveryAttemptsRef.current += 1;

    const attempt = recoveryAttemptsRef.current;

    console.warn(
      `[RADIO] Recuperação iniciada | motivo=${reason} | faixa="${track.name}" | tentativa=${attempt}/${MAX_RECOVERY_ATTEMPTS}`
    );

    // Se já tentou 3 vezes, pula para próxima faixa
    if (attempt > MAX_RECOVERY_ATTEMPTS) {
      console.error(
        `[RADIO] Não foi possível recuperar "${track.name}". Pulando faixa.`
      );

      recoveryAttemptsRef.current = 0;
      recoveringRef.current = false;

      goNextHard();
      return;
    }

    const resumeTime =
      Number.isFinite(activeEl.currentTime) && activeEl.currentTime > 0
        ? activeEl.currentTime
        : 0;

    const originalUrl = buildAudioUrl(track.url);

    // cache-busting para forçar nova conexão/requisição
    const retryUrl = `${originalUrl}${
      originalUrl.includes('?') ? '&' : '?'
    }radio_retry=${Date.now()}`;

    try {
      activeEl.pause();

      activeEl.removeAttribute('src');
      activeEl.load();

      activeEl.src = retryUrl;
      activeEl.load();

      // Retry progressivo:
      // tentativa 1 = 2s
      // tentativa 2 = 4s
      // tentativa 3 = 6s
      const delay = attempt * 2000;

      await new Promise<void>((resolve) => {
        recoveryTimerRef.current = window.setTimeout(() => {
          recoveryTimerRef.current = null;
          resolve();
        }, delay);
      });

      if (!isPlayingRef.current) {
        recoveringRef.current = false;
        return;
      }

      // Espera os metadados quando necessário
      if (activeEl.readyState < 1) {
        await new Promise<void>((resolve, reject) => {
          let finished = false;

          const cleanup = () => {
            activeEl.removeEventListener('loadedmetadata', onReady);
            activeEl.removeEventListener('canplay', onReady);
            activeEl.removeEventListener('error', onError);

            window.clearTimeout(timeout);
          };

          const onReady = () => {
            if (finished) return;
            finished = true;
            cleanup();
            resolve();
          };

          const onError = () => {
            if (finished) return;
            finished = true;
            cleanup();
            reject(new Error('Erro ao recarregar áudio'));
          };

          const timeout = window.setTimeout(() => {
            if (finished) return;

            finished = true;
            cleanup();
            reject(new Error('Timeout aguardando áudio'));
          }, 10000);

          activeEl.addEventListener('loadedmetadata', onReady);
          activeEl.addEventListener('canplay', onReady);
          activeEl.addEventListener('error', onError);
        });
      }

      // tenta continuar de onde estava
      if (
        resumeTime > 0 &&
        Number.isFinite(activeEl.duration) &&
        resumeTime < activeEl.duration - 1
      ) {
        try {
          activeEl.currentTime = resumeTime;
        } catch {}
      }

      await activeEl.play();

      console.info(
        `[RADIO] ✅ Reprodução recuperada | faixa="${track.name}" | tentativa=${attempt}`
      );

      recoveryAttemptsRef.current = 0;
      recoveringRef.current = false;

      lastKnownTimeRef.current = activeEl.currentTime || 0;
      lastProgressAtRef.current = Date.now();
    } catch (err) {
      console.error(
        `[RADIO] ❌ Tentativa ${attempt} falhou | faixa="${track.name}"`,
        err
      );

      recoveringRef.current = false;

      if (!isPlayingRef.current) return;

      // agenda próxima tentativa
      recoveryTimerRef.current = window.setTimeout(() => {
        recoveryTimerRef.current = null;
        recoverPlayback('retry');
      }, 1000);
    }
  }

  // ============================================================
  // 1) CARREGA PLAYLIST + TRACKS
  // ============================================================

  useEffect(() => {
    async function load() {
      setLoading(true);
      setError(null);

      restoringRef.current = true;

      try {
        let activePlaylist = urlPlaylist || '';

        if (!activePlaylist) {
          const { data: config } = await supabase
            .from('store_config')
            .select('current_playlist')
            .eq('id', 1)
            .single();

          activePlaylist = config?.current_playlist ?? 'loja';
        }

        setPlaylist(activePlaylist);

        const { data, error } = await supabase
          .from('tracks')
          .select('*')
          .eq('active', true)
          .eq('playlist', activePlaylist)
          .order('sort_order', { ascending: true })
          .order('created_at', { ascending: true });

        if (error) throw error;

        const list = (data || []) as Track[];

        tracksRef.current = list;
        setTracks(list);

        activeAudioRef.current = 0;
        crossfadeTriggeredRef.current = false;

        recoveryAttemptsRef.current = 0;
        recoveringRef.current = false;

        clearFadeTimer();
        clearRecoveryTimer();

        const saved = readSavedState();
        const sig = makePlaylistSig(list);

        if (
          saved &&
          saved.playlist === activePlaylist &&
          saved.sig === sig &&
          typeof saved.index === 'number' &&
          saved.index >= 0 &&
          saved.index < list.length
        ) {
          if (typeof saved.volume === 'number') {
            setVolume(saved.volume);
          }

          if (typeof saved.isPlaying === 'boolean') {
            setIsPlaying(saved.isPlaying);
            isPlayingRef.current = saved.isPlaying;
          }

          restoreTimeRef.current =
            typeof saved.time === 'number' ? saved.time : 0;

          currentIndexRef.current = saved.index;
          setCurrentIndex(saved.index);
        } else {
          restoreTimeRef.current = null;

          currentIndexRef.current = 0;
          setCurrentIndex(0);
        }

        setTimeout(() => {
          restoringRef.current = false;
        }, 0);
      } catch (err) {
        console.error('[RADIO] Erro carregando playlist:', err);

        setError('Não foi possível carregar as músicas.');

        tracksRef.current = [];
        setTracks([]);

        setTimeout(() => {
          restoringRef.current = false;
        }, 0);
      } finally {
        setLoading(false);
      }
    }

    load();

    return () => {
      clearFadeTimer();
      clearRecoveryTimer();
    };
  }, [urlPlaylist]);

  const currentTrack = tracks[currentIndex];

  // ============================================================
  // 2) QUANDO MUDA FAIXA, CARREGA NO ÁUDIO ATIVO
  // ============================================================

  useEffect(() => {
    if (!currentTrack?.url) return;

    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    currentIndexRef.current = currentIndex;

    recoveryAttemptsRef.current = 0;
    recoveringRef.current = false;

    clearRecoveryTimer();

    if (skipLoadOnIndexChangeRef.current) {
      skipLoadOnIndexChangeRef.current = false;

      clearFadeTimer();
      crossfadeTriggeredRef.current = false;

      const active = activeAudioRef.current;

      setEffectiveVolumes(
        active === 0 ? 1 : 0,
        active === 0 ? 0 : 1
      );

      lastKnownTimeRef.current = getActiveAudioEl()?.currentTime || 0;
      lastProgressAtRef.current = Date.now();

      forceSaveNow();
      return;
    }

    clearFadeTimer();
    crossfadeTriggeredRef.current = false;

    const active = activeAudioRef.current;

    const activeEl = active === 0 ? a : b;
    const inactiveEl = active === 0 ? b : a;

    inactiveEl.pause();
    inactiveEl.removeAttribute('src');
    inactiveEl.load();

    activeEl.pause();
    activeEl.currentTime = 0;

    activeEl.src = buildAudioUrl(currentTrack.url);
    activeEl.load();

    setEffectiveVolumes(
      active === 0 ? 1 : 0,
      active === 0 ? 0 : 1
    );

    // reset watchdog
    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    const onLoaded = () => {
      if (restoreTimeRef.current !== null) {
        try {
          activeEl.currentTime = Math.max(
            0,
            restoreTimeRef.current
          );
        } catch {}

        restoreTimeRef.current = null;
      }

      activeEl.removeEventListener('loadedmetadata', onLoaded);
    };

    activeEl.addEventListener('loadedmetadata', onLoaded);

    if (isPlayingRef.current) {
      activeEl.play().catch((err) => {
        console.error(
          `[RADIO] Erro ao iniciar faixa "${currentTrack.name}"`,
          err
        );

        // NÃO faz setIsPlaying(false)
        recoverPlayback('play_failed');
      });
    }

    return () => {
      activeEl.removeEventListener('loadedmetadata', onLoaded);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, currentTrack?.url]);

  // ============================================================
  // 3) PLAY / PAUSE
  // ============================================================

  useEffect(() => {
    isPlayingRef.current = isPlaying;

    const activeEl = getActiveAudioEl();

    if (!activeEl) return;

    if (isPlaying) {
      activeEl.play().catch((err) => {
        console.error('[RADIO] Erro em play():', err);

        // NÃO coloca isPlaying false por erro de rede
        recoverPlayback('play_failed');
      });

      requestWakeLock();
    } else {
      clearRecoveryTimer();

      audioARef.current?.pause();
      audioBRef.current?.pause();

      releaseWakeLock();
    }

    forceSaveNow();

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // ============================================================
  // 4) VOLUME
  // ============================================================

  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    if (fadeTimerRef.current !== null) return;

    const active = activeAudioRef.current;

    setEffectiveVolumes(
      active === 0 ? 1 : 0,
      active === 0 ? 0 : 1
    );

    forceSaveNow();

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volume]);

  // ============================================================
  // 5) AUTOSAVE
  // ============================================================

  useEffect(() => {
    if (!tracks.length) return;

    const interval = window.setInterval(() => {
      if (restoringRef.current) return;

      const now = Date.now();

      if (now - lastSaveAtRef.current < 8000) return;

      lastSaveAtRef.current = now;

      forceSaveNow();
    }, 10000);

    const onBeforeUnload = () => {
      forceSaveNow();
    };

    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracks, playlist, currentIndex, volume, isPlaying]);

  // ============================================================
  // 6) CROSSFADE
  // ============================================================

  function maybeCrossfade() {
    const list = tracksRef.current;

    if (!list.length) return;
    if (crossfadeTriggeredRef.current) return;
    if (!isPlayingRef.current) return;
    if (recoveringRef.current) return;

    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    const active = activeAudioRef.current;

    const activeEl = active === 0 ? a : b;
    const inactiveEl = active === 0 ? b : a;

    const duration = activeEl.duration;
    const current = activeEl.currentTime;

    if (!Number.isFinite(duration) || duration <= 0) return;

    const timeLeft = duration - current;

    if (timeLeft > CROSSFADE_SECONDS) return;

    crossfadeTriggeredRef.current = true;

    clearFadeTimer();

    const currentIdx = currentIndexRef.current;
    const nextIndex = (currentIdx + 1) % list.length;
    const nextTrack = list[nextIndex];

    if (!nextTrack?.url) {
      crossfadeTriggeredRef.current = false;
      return;
    }

    inactiveEl.pause();
    inactiveEl.currentTime = 0;
    inactiveEl.src = buildAudioUrl(nextTrack.url);
    inactiveEl.load();

    setEffectiveVolumes(
      active === 0 ? 1 : 0,
      active === 0 ? 0 : 1
    );

    inactiveEl
      .play()
      .then(() => {
        const steps = Math.max(
          1,
          Math.round(
            (CROSSFADE_SECONDS * 1000) / FADE_STEP_MS
          )
        );

        let i = 0;

        fadeTimerRef.current = window.setInterval(() => {
          i++;

          const t = i / steps;

          const outVol = 1 - t;
          const inVol = t;

          if (active === 0) {
            setEffectiveVolumes(outVol, inVol);
          } else {
            setEffectiveVolumes(inVol, outVol);
          }

          if (i >= steps) {
            clearFadeTimer();

            // Primeiro muda qual elemento é considerado ativo
            activeAudioRef.current = active === 0 ? 1 : 0;

            // Depois encerra o anterior
            activeEl.pause();
            activeEl.currentTime = 0;

            currentIndexRef.current = nextIndex;

            skipLoadOnIndexChangeRef.current = true;

            recoveryAttemptsRef.current = 0;
            recoveringRef.current = false;

            lastKnownTimeRef.current =
              inactiveEl.currentTime || 0;

            lastProgressAtRef.current = Date.now();

            setCurrentIndex(nextIndex);

            crossfadeTriggeredRef.current = false;
          }
        }, FADE_STEP_MS);
      })
      .catch((err) => {
        console.error(
          `[RADIO] Falha carregando próxima faixa no crossfade: "${nextTrack.name}"`,
          err
        );

        clearFadeTimer();
        crossfadeTriggeredRef.current = false;

        /*
          Não mata o player.

          Deixa a faixa atual terminar.
          O evento "ended" fará a troca normal.
        */
      });
  }

  // ============================================================
  // TIME UPDATE
  // ============================================================

  function handleTimeUpdate() {
    maybeCrossfade();

    const activeEl = getActiveAudioEl();

    if (!activeEl) return;

    const t = activeEl.currentTime || 0;
    const now = Date.now();

    // progresso real detectado
    if (t > lastKnownTimeRef.current + 0.2) {
      lastKnownTimeRef.current = t;
      lastProgressAtRef.current = now;

      // se está andando normalmente, considera recuperação concluída
      if (recoveryAttemptsRef.current > 0) {
        recoveryAttemptsRef.current = 0;
      }
    }

    if (now - lastSaveAtRef.current >= 8000) {
      lastSaveAtRef.current = now;

      if (!restoringRef.current) {
        forceSaveNow();
      }
    }
  }

  // ============================================================
  // 7) WATCHDOG
  // ============================================================

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!isPlayingRef.current) return;
      if (!tracksRef.current.length) return;
      if (recoveringRef.current) return;

      const activeEl = getActiveAudioEl();

      if (!activeEl) return;

      const now = Date.now();
      const stuckMs = now - lastProgressAtRef.current;

      /*
        Caso 1:
        navegador deixou o áudio pausado sozinho.
      */
      if (activeEl.paused && !activeEl.ended) {
        console.warn(
          '[RADIO] Watchdog encontrou áudio pausado inesperadamente.'
        );

        recoverPlayback('watchdog_paused');
        return;
      }

      /*
        Caso 2:
        áudio deveria estar tocando,
        mas currentTime não avança.
      */
      if (stuckMs > STUCK_AFTER_MS) {
        console.warn(
          `[RADIO] Watchdog: sem progresso há ${Math.round(
            stuckMs / 1000
          )}s`
        );

        recoverPlayback('watchdog_sem_progresso');
      }
    }, WATCHDOG_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 8) EVENTOS DO ELEMENTO AUDIO
  // ============================================================

  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    const onEnded = (e: Event) => {
      const activeEl = getActiveAudioEl();

      if (
        e.target === activeEl &&
        !crossfadeTriggeredRef.current
      ) {
        console.info('[RADIO] Faixa terminou normalmente.');

        goNextHard();
      }
    };

    const onError = (e: Event) => {
      const activeEl = getActiveAudioEl();

      // ignora erro do player inativo
      if (e.target !== activeEl) return;

      const mediaError = activeEl?.error;

      console.error(
        `[RADIO] Evento ERROR | código=${
          mediaError?.code ?? 'desconhecido'
        } | faixa="${
          tracksRef.current[currentIndexRef.current]?.name ??
          'desconhecida'
        }"`
      );

      lastProgressAtRef.current = Date.now() - STUCK_AFTER_MS - 1000;

      recoverPlayback(
        `audio_error_${mediaError?.code ?? 'unknown'}`
      );
    };

    const onStalled = (e: Event) => {
      const activeEl = getActiveAudioEl();

      if (e.target !== activeEl) return;

      console.warn(
        `[RADIO] Evento STALLED | faixa="${
          tracksRef.current[currentIndexRef.current]?.name ??
          'desconhecida'
        }"`
      );

      lastProgressAtRef.current =
        Date.now() - STUCK_AFTER_MS - 1000;

      recoverPlayback('stalled');
    };

    const onWaiting = (e: Event) => {
      const activeEl = getActiveAudioEl();

      if (e.target !== activeEl) return;

      console.warn(
        `[RADIO] Evento WAITING | faixa="${
          tracksRef.current[currentIndexRef.current]?.name ??
          'desconhecida'
        }"`
      );

      /*
        WAITING pode acontecer por poucos milissegundos normalmente.
        Não recuperamos imediatamente.

        Apenas deixamos o watchdog verificar se realmente travou.
      */
    };

    const onPlaying = (e: Event) => {
      const activeEl = getActiveAudioEl();

      if (e.target !== activeEl) return;

      lastProgressAtRef.current = Date.now();

      console.info(
        `[RADIO] ▶ Tocando: ${
          tracksRef.current[currentIndexRef.current]?.name ??
          'desconhecida'
        }`
      );
    };

    a.addEventListener('ended', onEnded);
    b.addEventListener('ended', onEnded);

    a.addEventListener('error', onError);
    b.addEventListener('error', onError);

    a.addEventListener('stalled', onStalled);
    b.addEventListener('stalled', onStalled);

    a.addEventListener('waiting', onWaiting);
    b.addEventListener('waiting', onWaiting);

    a.addEventListener('playing', onPlaying);
    b.addEventListener('playing', onPlaying);

    return () => {
      a.removeEventListener('ended', onEnded);
      b.removeEventListener('ended', onEnded);

      a.removeEventListener('error', onError);
      b.removeEventListener('error', onError);

      a.removeEventListener('stalled', onStalled);
      b.removeEventListener('stalled', onStalled);

      a.removeEventListener('waiting', onWaiting);
      b.removeEventListener('waiting', onWaiting);

      a.removeEventListener('playing', onPlaying);
      b.removeEventListener('playing', onPlaying);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 9) VOLTOU PARA ABA / JANELA
  // ============================================================

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden && isPlayingRef.current) {
        requestWakeLock();

        const activeEl = getActiveAudioEl();

        if (activeEl?.paused) {
          activeEl.play().catch((err) => {
            console.error(
              '[RADIO] Falha retomando após visibilitychange',
              err
            );

            recoverPlayback('visibility_resume_failed');
          });
        }
      }
    };

    document.addEventListener('visibilitychange', onVis);

    return () => {
      document.removeEventListener('visibilitychange', onVis);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 10) VOLTOU INTERNET
  // ============================================================

  useEffect(() => {
    const onOnline = () => {
      console.info('[RADIO] 🌐 Internet voltou.');

      lastProgressAtRef.current = Date.now();

      if (isPlayingRef.current) {
        recoverPlayback('internet_online');
      }
    };

    const onOffline = () => {
      console.warn('[RADIO] 🌐 Navegador detectou internet OFFLINE.');
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // CONTROLES
  // ============================================================

  function handlePlayPause() {
    if (!isPlayingRef.current) {
      requestWakeLock();

      recoveryAttemptsRef.current = 0;
      recoveringRef.current = false;
      lastProgressAtRef.current = Date.now();
    }

    setIsPlaying((prev) => !prev);
  }

  function handleNext() {
    if (!tracks.length) return;

    forceSaveNow();

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current = false;
    recoveringRef.current = false;
    recoveryAttemptsRef.current = 0;

    setCurrentIndex(
      (prev) => (prev + 1) % tracks.length
    );

    setIsPlaying(true);
  }

  function handlePrev() {
    if (!tracks.length) return;

    forceSaveNow();

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current = false;
    recoveringRef.current = false;
    recoveryAttemptsRef.current = 0;

    setCurrentIndex((prev) =>
      prev - 1 < 0 ? tracks.length - 1 : prev - 1
    );

    setIsPlaying(true);
  }

  function handleVolumeChange(
    e: ChangeEvent<HTMLInputElement>
  ) {
    setVolume(Number(e.target.value));
  }

  // ============================================================
  // UI - LOADING
  // ============================================================

  if (loading) {
    return (
      <main className="radio-bg">
        <div className="radio-card">
          <p className="radio-chip">Carregando player…</p>

          <h1 className="radio-title">
            Rádio Fórmula Foz
          </h1>

          <p className="radio-sub">
            Preparando a trilha sonora da loja.
          </p>
        </div>
      </main>
    );
  }

  // ============================================================
  // UI - ERRO
  // ============================================================

  if (error || !tracks.length) {
    return (
      <main className="radio-bg">
        <div className="radio-card">
          <p className="radio-chip">Player</p>

          <h1 className="radio-title">
            Rádio Fórmula Foz
          </h1>

          <div className="radio-error">
            <span>😕</span>

            <div>
              <p>
                {error ||
                  'Nenhuma música ativa encontrada para esta playlist.'}
              </p>

              <small>
                Playlist atual:{' '}
                <strong>{playlist}</strong>
              </small>
            </div>
          </div>
        </div>
      </main>
    );
  }

  // ============================================================
  // UI - PLAYER
  // ============================================================

  return (
    <main className="radio-bg">
      <div className="radio-card">
        <div className="radio-header">
          <div>
            <p className="radio-chip">
              Player da loja
            </p>

            <h1 className="radio-title">
              Rádio Fórmula Foz
            </h1>

            <p className="radio-sub">
              Ambiente pronto para receber os clientes.
            </p>
          </div>

          <div className="radio-pill">
            Playlist:&nbsp;
            <strong>{playlist}</strong>
          </div>
        </div>

        <div className="radio-body">
          <div className="radio-cover">
            <div className="radio-cover-inner">
              <span className="radio-cover-icon">
                ♫
              </span>
            </div>
          </div>

          <div className="radio-track-info">
            <p className="radio-now-playing">
              Reproduzindo agora
            </p>

            <p className="radio-track-name">
              {tracks[currentIndex]?.name}
            </p>

            <p className="radio-track-meta">
              Faixa {currentIndex + 1} de{' '}
              {tracks.length}
            </p>
          </div>

          <div className="radio-controls">
            <button
              type="button"
              className="radio-btn ghost"
              onClick={handlePrev}
            >
              ‹‹
            </button>

            <button
              type="button"
              className="radio-btn primary"
              onClick={handlePlayPause}
            >
              {isPlaying ? 'Pausar' : 'Tocar'}
            </button>

            <button
              type="button"
              className="radio-btn ghost"
              onClick={handleNext}
            >
              ››
            </button>
          </div>

          <div
            style={{
              marginTop: 20,
              textAlign: 'center',
            }}
          >
            <p
              style={{
                marginBottom: 6,
                opacity: 0.8,
              }}
            >
              Volume
            </p>

            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={volume}
              onChange={handleVolumeChange}
              style={{ width: '80%' }}
            />
          </div>

          {/* Dois players para crossfade */}
          <audio
            ref={audioARef}
            onTimeUpdate={handleTimeUpdate}
            preload="auto"
          />

          <audio
            ref={audioBRef}
            onTimeUpdate={handleTimeUpdate}
            preload="auto"
          />

          <div className="radio-footer">
            <div className="radio-dot" />

            <span>
              Reprodução contínua enquanto o navegador
              estiver aberto.
            </span>
          </div>
        </div>
      </div>
    </main>
  );
}