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

  // crossfade
  const CROSSFADE_SECONDS = 2.0;
  const FADE_STEP_MS = 60;

  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);
  const activeAudioRef = useRef<0 | 1>(0);
  const crossfadeTriggeredRef = useRef(false);
  const fadeTimerRef = useRef<number | null>(null);

  // restore / save
  const restoringRef = useRef(true);
  const restoreTimeRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef<number>(0);
  const skipLoadOnIndexChangeRef = useRef(false);

  // watchdog (pra detectar travas)
  const lastProgressAtRef = useRef<number>(Date.now());
  const lastKnownTimeRef = useRef<number>(0);

  // wake lock
  const wakeLockRef = useRef<any | null>(null);

  function clearFadeTimer() {
    if (fadeTimerRef.current) {
      window.clearInterval(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }
  }

  function setEffectiveVolumes(aVol: number, bVol: number) {
    const a = audioARef.current;
    const b = audioBRef.current;
    if (a) a.volume = Math.max(0, Math.min(1, aVol * volume));
    if (b) b.volume = Math.max(0, Math.min(1, bVol * volume));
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
    if (!tracks.length) return;

    const activeEl = getActiveAudioEl();
    if (!activeEl) return;

    writeSavedState({
      playlist,
      sig: makePlaylistSig(tracks),
      index: currentIndex,
      time: activeEl.currentTime || 0,
      volume,
      isPlaying,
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
      // pode falhar em modo economia / permissões / etc. Sem drama.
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

  // 1) carregar playlist + tracks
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
        setTracks(list);

        activeAudioRef.current = 0;
        crossfadeTriggeredRef.current = false;
        clearFadeTimer();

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
          if (typeof saved.volume === 'number') setVolume(saved.volume);
          if (typeof saved.isPlaying === 'boolean') setIsPlaying(saved.isPlaying);

          restoreTimeRef.current = typeof saved.time === 'number' ? saved.time : 0;
          setCurrentIndex(saved.index);
        } else {
          restoreTimeRef.current = null;
          setCurrentIndex(0);
        }

        setTimeout(() => {
          restoringRef.current = false;
        }, 0);
      } catch (err) {
        console.error(err);
        setError('Não foi possível carregar as músicas.');
        setTracks([]);
        setTimeout(() => {
          restoringRef.current = false;
        }, 0);
      } finally {
        setLoading(false);
      }
    }

    load();
  }, [urlPlaylist]);

  const currentTrack = tracks[currentIndex];

  // 2) quando muda faixa oficial, carrega no áudio ativo
  useEffect(() => {
    if (!currentTrack?.url) return;

    const a = audioARef.current;
    const b = audioBRef.current;
    if (!a || !b) return;

    if (skipLoadOnIndexChangeRef.current) {
      skipLoadOnIndexChangeRef.current = false;
      clearFadeTimer();
      crossfadeTriggeredRef.current = false;

      const active = activeAudioRef.current;
      setEffectiveVolumes(active === 0 ? 1 : 0, active === 0 ? 0 : 1);

      forceSaveNow();
      return;
    }

    clearFadeTimer();
    crossfadeTriggeredRef.current = false;

    const active = activeAudioRef.current;
    const activeEl = active === 0 ? a : b;
    const inactiveEl = active === 0 ? b : a;

    inactiveEl.pause();
    inactiveEl.currentTime = 0;

    activeEl.pause();
    activeEl.currentTime = 0;
    activeEl.src = buildAudioUrl(currentTrack.url);

    setEffectiveVolumes(active === 0 ? 1 : 0, active === 0 ? 0 : 1);

    // reset watchdog markers
    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    const onLoaded = () => {
      if (restoreTimeRef.current != null) {
        try {
          activeEl.currentTime = Math.max(0, restoreTimeRef.current);
        } catch {}
        restoreTimeRef.current = null;
      }
      activeEl.removeEventListener('loadedmetadata', onLoaded);
    };
    activeEl.addEventListener('loadedmetadata', onLoaded);

    if (isPlaying) {
      activeEl.play().catch(() => setIsPlaying(false));
    }
  }, [currentIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // 3) play/pause
  useEffect(() => {
    const activeEl = getActiveAudioEl();
    if (!activeEl) return;

    if (isPlaying) {
      activeEl.play().catch(() => setIsPlaying(false));
      requestWakeLock(); // tenta manter acordado enquanto toca
    } else {
      audioARef.current?.pause();
      audioBRef.current?.pause();
      releaseWakeLock();
    }

    forceSaveNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // 4) volume (não atrapalha crossfade)
  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;
    if (!a || !b) return;

    if (fadeTimerRef.current != null) return;

    const active = activeAudioRef.current;
    setEffectiveVolumes(active === 0 ? 1 : 0, active === 0 ? 0 : 1);

    forceSaveNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volume]);

  // 5) autosave a cada 10s + beforeunload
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

  // 6) crossfade
  function maybeCrossfade() {
    if (!tracks.length) return;
    if (crossfadeTriggeredRef.current) return;
    if (!isPlaying) return;

    const a = audioARef.current;
    const b = audioBRef.current;
    if (!a || !b) return;

    const active = activeAudioRef.current;
    const activeEl = active === 0 ? a : b;
    const inactiveEl = active === 0 ? b : a;

    const duration = activeEl.duration;
    const current = activeEl.currentTime;
    if (!isFinite(duration) || duration <= 0) return;

    const timeLeft = duration - current;

    if (timeLeft <= CROSSFADE_SECONDS) {
      crossfadeTriggeredRef.current = true;
      clearFadeTimer();

      const nextIndex = (currentIndex + 1) % tracks.length;
      const nextTrack = tracks[nextIndex];
      if (!nextTrack?.url) return;

      inactiveEl.pause();
      inactiveEl.currentTime = 0;
      inactiveEl.src = buildAudioUrl(nextTrack.url);

      setEffectiveVolumes(active === 0 ? 1 : 0, active === 0 ? 0 : 1);

      inactiveEl
        .play()
        .then(() => {
          const steps = Math.max(1, Math.round((CROSSFADE_SECONDS * 1000) / FADE_STEP_MS));
          let i = 0;

          fadeTimerRef.current = window.setInterval(() => {
            i++;
            const t = i / steps;

            const outVol = 1 - t;
            const inVol = t;

            if (active === 0) setEffectiveVolumes(outVol, inVol);
            else setEffectiveVolumes(inVol, outVol);

            if (i >= steps) {
              clearFadeTimer();

              activeEl.pause();
              activeEl.currentTime = 0;

              activeAudioRef.current = active === 0 ? 1 : 0;

              skipLoadOnIndexChangeRef.current = true;
              setCurrentIndex(nextIndex);

              crossfadeTriggeredRef.current = false;
            }
          }, FADE_STEP_MS);
        })
        .catch(() => {
          setCurrentIndex((prev) => (prev + 1) % tracks.length);
          crossfadeTriggeredRef.current = false;
        });
    }
  }

  function goNextHard() {
    if (!tracks.length) return;
    clearFadeTimer();
    crossfadeTriggeredRef.current = false;
    setCurrentIndex((prev) => (prev + 1) % tracks.length);
    setIsPlaying(true);
  }

  function handleTimeUpdate() {
    maybeCrossfade();

    const activeEl = getActiveAudioEl();
    if (activeEl) {
      const t = activeEl.currentTime || 0;
      const now = Date.now();

      // marca progresso real
      if (t > lastKnownTimeRef.current + 0.2) {
        lastKnownTimeRef.current = t;
        lastProgressAtRef.current = now;
      }

      // salva a cada ~8s enquanto toca
      if (now - lastSaveAtRef.current >= 8000) {
        lastSaveAtRef.current = now;
        if (!restoringRef.current) forceSaveNow();
      }
    }
  }

  // 7) watchdog: se o browser pausar/travar, tenta recuperar
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!isPlaying) return;
      const activeEl = getActiveAudioEl();
      if (!activeEl) return;

      // se pausou sozinho (sem ser ação do usuário)
      if (activeEl.paused && !document.hidden) {
        activeEl.play().catch(() => {});
      }

      // se ficou sem progresso por muito tempo: recarrega o src e tenta continuar
      const now = Date.now();
      const stuckMs = now - lastProgressAtRef.current;
      if (stuckMs > 30000) {
        const wasTime = activeEl.currentTime || 0;
        const src = activeEl.src;

        try {
          activeEl.pause();
          activeEl.src = src;
          activeEl.load();
          const onCanPlay = () => {
            activeEl.removeEventListener('canplay', onCanPlay);
            try {
              activeEl.currentTime = wasTime;
            } catch {}
            activeEl.play().catch(() => {});
            lastProgressAtRef.current = Date.now();
          };
          activeEl.addEventListener('canplay', onCanPlay);
        } catch {
          // se der ruim, só avança
          goNextHard();
        }
      }
    }, 15000);

    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, tracks.length]);

  // 8) eventos: ended / stalled / waiting / pause inesperado
  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;
    if (!a || !b) return;

    const onEnded = (e: Event) => {
      // se foi o áudio ativo que terminou e não rolou crossfade, avança
      const activeEl = getActiveAudioEl();
      if (e.target === activeEl && !crossfadeTriggeredRef.current) {
        goNextHard();
      }
    };

    const onStallLike = () => {
      // marca como "sem progresso", watchdog vai cuidar
      lastProgressAtRef.current = Date.now() - 31000;
    };

    const onPause = (e: Event) => {
      if (!isPlaying) return;
      const activeEl = getActiveAudioEl();
      if (e.target === activeEl && !document.hidden) {
        activeEl.play().catch(() => {});
      }
    };

    a.addEventListener('ended', onEnded);
    b.addEventListener('ended', onEnded);

    a.addEventListener('stalled', onStallLike);
    b.addEventListener('stalled', onStallLike);
    a.addEventListener('waiting', onStallLike);
    b.addEventListener('waiting', onStallLike);
    a.addEventListener('error', onStallLike);
    b.addEventListener('error', onStallLike);

    a.addEventListener('pause', onPause);
    b.addEventListener('pause', onPause);

    return () => {
      a.removeEventListener('ended', onEnded);
      b.removeEventListener('ended', onEnded);

      a.removeEventListener('stalled', onStallLike);
      b.removeEventListener('stalled', onStallLike);
      a.removeEventListener('waiting', onStallLike);
      b.removeEventListener('waiting', onStallLike);
      a.removeEventListener('error', onStallLike);
      b.removeEventListener('error', onStallLike);

      a.removeEventListener('pause', onPause);
      b.removeEventListener('pause', onPause);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, currentIndex, tracks.length]);

  // 9) quando voltar pra aba, tenta retomar wake lock e play
  useEffect(() => {
    const onVis = () => {
      if (!document.hidden && isPlaying) {
        requestWakeLock();
        const activeEl = getActiveAudioEl();
        activeEl?.play().catch(() => {});
      }
      if (document.hidden) {
        // não forço release porque em desktop às vezes atrapalha,
        // mas se quiser economizar pode descomentar:
        // releaseWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // controles
  function handlePlayPause() {
    // quando for "tocar", é um ótimo momento pra pedir wake lock (gesto do usuário)
    if (!isPlaying) requestWakeLock();
    setIsPlaying((prev) => !prev);
  }

  function handleNext() {
    if (!tracks.length) return;
    forceSaveNow();
    clearFadeTimer();
    crossfadeTriggeredRef.current = false;
    setCurrentIndex((prev) => (prev + 1) % tracks.length);
    setIsPlaying(true);
  }

  function handlePrev() {
    if (!tracks.length) return;
    forceSaveNow();
    clearFadeTimer();
    crossfadeTriggeredRef.current = false;
    setCurrentIndex((prev) => (prev - 1 < 0 ? tracks.length - 1 : prev - 1));
    setIsPlaying(true);
  }

  function handleVolumeChange(e: ChangeEvent<HTMLInputElement>) {
    setVolume(Number(e.target.value));
  }

  // UI states
  if (loading) {
    return (
      <main className="radio-bg">
        <div className="radio-card">
          <p className="radio-chip">Carregando player…</p>
          <h1 className="radio-title">Rádio Fórmula Foz</h1>
          <p className="radio-sub">Preparando a trilha sonora da loja.</p>
        </div>
      </main>
    );
  }

  if (error || !tracks.length) {
    return (
      <main className="radio-bg">
        <div className="radio-card">
          <p className="radio-chip">Player</p>
          <h1 className="radio-title">Rádio Fórmula Foz</h1>
          <div className="radio-error">
            <span>😕</span>
            <div>
              <p>{error || 'Nenhuma música ativa encontrada para esta playlist.'}</p>
              <small>
                Playlist atual: <strong>{playlist}</strong>
              </small>
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="radio-bg">
      <div className="radio-card">
        <div className="radio-header">
          <div>
            <p className="radio-chip">Player da loja</p>
            <h1 className="radio-title">Rádio Fórmula Foz</h1>
            <p className="radio-sub">Ambiente pronto para receber os clientes.</p>
          </div>

          <div className="radio-pill">
            Playlist:&nbsp;<strong>{playlist}</strong>
          </div>
        </div>

        <div className="radio-body">
          <div className="radio-cover">
            <div className="radio-cover-inner">
              <span className="radio-cover-icon">♫</span>
            </div>
          </div>

          <div className="radio-track-info">
            <p className="radio-now-playing">Reproduzindo agora</p>
            <p className="radio-track-name">{tracks[currentIndex]?.name}</p>
            <p className="radio-track-meta">
              Faixa {currentIndex + 1} de {tracks.length}
            </p>
          </div>

          <div className="radio-controls">
            <button type="button" className="radio-btn ghost" onClick={handlePrev}>
              ‹‹
            </button>

            <button type="button" className="radio-btn primary" onClick={handlePlayPause}>
              {isPlaying ? 'Pausar' : 'Tocar'}
            </button>

            <button type="button" className="radio-btn ghost" onClick={handleNext}>
              ››
            </button>
          </div>

          <div style={{ marginTop: 20, textAlign: 'center' }}>
            <p style={{ marginBottom: 6, opacity: 0.8 }}>Volume</p>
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

          {/* 2 audios */}
          <audio ref={audioARef} onTimeUpdate={handleTimeUpdate} />
          <audio ref={audioBRef} onTimeUpdate={handleTimeUpdate} />

          <div className="radio-footer">
            <div className="radio-dot" />
            <span>Reprodução contínua enquanto o navegador estiver aberto.</span>
          </div>
        </div>
      </div>
    </main>
  );
}
