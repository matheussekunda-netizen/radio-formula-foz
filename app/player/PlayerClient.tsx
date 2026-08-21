'use client';

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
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

const WATCHDOG_INTERVAL_MS = 4000;
const STUCK_AFTER_MS = 12000;

function makePlaylistSig(list: Track[]) {
  return `${list.length}:${list.map((track) => track.id).join(',')}`;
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

  const [playlist, setPlaylist] = useState('loja');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(true);
  const [volume, setVolume] = useState(1);

  const [needsUserPlay, setNeedsUserPlay] = useState(false);
  const [waitingForNetwork, setWaitingForNetwork] = useState(false);

  // ============================================================
  // AUDIO ÚNICO
  // ============================================================

  const audioRef = useRef<HTMLAudioElement | null>(null);

  // ============================================================
  // REFS
  // ============================================================

  const tracksRef = useRef<Track[]>([]);
  const currentIndexRef = useRef(0);
  const isPlayingRef = useRef(true);
  const volumeRef = useRef(1);

  const onlineRef = useRef(true);
  const advancingRef = useRef(false);

  const pendingNextOnReconnectRef = useRef(false);

  const lastKnownTimeRef = useRef(0);
  const lastProgressAtRef = useRef(Date.now());

  const restoringRef = useRef(true);
  const restoreTimeRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef(0);

  const wakeLockRef = useRef<any | null>(null);

  // ============================================================
  // SINCRONIZA STATE
  // ============================================================

  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

  useEffect(() => {
    currentIndexRef.current = currentIndex;
  }, [currentIndex]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    volumeRef.current = volume;

    if (audioRef.current) {
      audioRef.current.volume = volume;
    }
  }, [volume]);

  // ============================================================
  // HELPERS
  // ============================================================

  function isNotAllowedError(err: unknown) {
    return (
      err instanceof DOMException &&
      err.name === 'NotAllowedError'
    );
  }

  async function requestWakeLock() {
    try {
      // @ts-ignore
      if (!('wakeLock' in navigator)) return;

      if (wakeLockRef.current) return;

      // @ts-ignore
      wakeLockRef.current =
        await navigator.wakeLock.request('screen');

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

  function forceSaveNow() {
    if (restoringRef.current) return;
    if (!tracksRef.current.length) return;

    const audio = audioRef.current;

    writeSavedState({
      playlist,
      sig: makePlaylistSig(tracksRef.current),
      index: currentIndexRef.current,
      time: audio?.currentTime || 0,
      volume: volumeRef.current,
      isPlaying: isPlayingRef.current,
      updatedAt: Date.now(),
    });
  }

  function resetAudio() {
    const audio = audioRef.current;
    if (!audio) return;

    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {}
  }

  // ============================================================
  // AUTOPLAY
  // ============================================================

  function handleAutoplayBlocked() {
    console.warn(
      '[RADIO] Autoplay bloqueado. Clique em Tocar.'
    );

    isPlayingRef.current = false;

    setIsPlaying(false);
    setNeedsUserPlay(true);
  }

  // ============================================================
  // PRÓXIMA FAIXA
  // ============================================================

  function goNext(reason: string) {
    const list = tracksRef.current;

    if (!list.length) return;

    if (!onlineRef.current) {
      pendingNextOnReconnectRef.current = true;
      setWaitingForNetwork(true);

      console.warn(
        `[RADIO] Sem internet. Próxima faixa pendente | motivo=${reason}`
      );

      return;
    }

    if (advancingRef.current) return;

    advancingRef.current = true;

    const oldIndex = currentIndexRef.current;
    const nextIndex = (oldIndex + 1) % list.length;

    console.warn(
      `[RADIO] ⏭ PRÓXIMA | motivo=${reason} | "${
        list[oldIndex]?.name ?? '?'
      }" -> "${list[nextIndex]?.name ?? '?'}"`
    );

    pendingNextOnReconnectRef.current = false;
    setWaitingForNetwork(false);

    resetAudio();

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    currentIndexRef.current = nextIndex;
    setCurrentIndex(nextIndex);

    if (!isPlayingRef.current) {
      isPlayingRef.current = true;
      setIsPlaying(true);
    }

    window.setTimeout(() => {
      advancingRef.current = false;
    }, 500);
  }

  // ============================================================
  // FAIXA ANTERIOR
  // ============================================================

  function goPrevious() {
    const list = tracksRef.current;

    if (!list.length) return;
    if (!onlineRef.current) return;

    const prevIndex =
      currentIndexRef.current - 1 < 0
        ? list.length - 1
        : currentIndexRef.current - 1;

    resetAudio();

    currentIndexRef.current = prevIndex;
    setCurrentIndex(prevIndex);

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    isPlayingRef.current = true;
    setIsPlaying(true);
  }

  // ============================================================
  // FALHA
  // ============================================================

  function handlePlaybackFailure(
    reason: string,
    err?: unknown
  ) {
    if (isNotAllowedError(err)) {
      handleAutoplayBlocked();
      return;
    }

    console.error(
      `[RADIO] Falha | motivo=${reason} | faixa="${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }"`,
      err ?? ''
    );

    if (!onlineRef.current) {
      pendingNextOnReconnectRef.current = true;
      setWaitingForNetwork(true);

      console.warn(
        '[RADIO] Aguardando internet voltar.'
      );

      return;
    }

    // Rádio: não repete música com erro.
    goNext(reason);
  }

  // ============================================================
  // 1) CARREGA PLAYLIST
  // ============================================================

  useEffect(() => {
    async function load() {
      setLoading(true);
      setError(null);

      restoringRef.current = true;

      try {
        onlineRef.current = navigator.onLine;

        let activePlaylist = urlPlaylist || '';

        if (!activePlaylist) {
          const { data: config } = await supabase
            .from('store_config')
            .select('current_playlist')
            .eq('id', 1)
            .single();

          activePlaylist =
            config?.current_playlist ?? 'loja';
        }

        setPlaylist(activePlaylist);

        const {
          data,
          error: tracksError,
        } = await supabase
          .from('tracks')
          .select('*')
          .eq('active', true)
          .eq('playlist', activePlaylist)
          .order('sort_order', {
            ascending: true,
          })
          .order('created_at', {
            ascending: true,
          });

        if (tracksError) {
          throw tracksError;
        }

        const list = (data || []) as Track[];

        tracksRef.current = list;
        setTracks(list);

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
            volumeRef.current = saved.volume;
            setVolume(saved.volume);
          }

          if (typeof saved.isPlaying === 'boolean') {
            isPlayingRef.current = saved.isPlaying;
            setIsPlaying(saved.isPlaying);
          }

          restoreTimeRef.current =
            typeof saved.time === 'number'
              ? saved.time
              : 0;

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
        console.error(
          '[RADIO] Erro carregando playlist',
          err
        );

        setError(
          'Não foi possível carregar as músicas.'
        );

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
  }, [urlPlaylist]);

  const currentTrack = tracks[currentIndex];

  // ============================================================
  // 2) CARREGA MÚSICA
  // ============================================================

  useEffect(() => {
    if (!currentTrack?.url) return;

    const audio = audioRef.current;
    if (!audio) return;

    currentIndexRef.current = currentIndex;

    resetAudio();

    audio.src = buildAudioUrl(currentTrack.url);
    audio.preload = 'auto';
    audio.volume = volumeRef.current;

    audio.load();

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    const handleLoadedMetadata = () => {
      if (restoreTimeRef.current !== null) {
        try {
          audio.currentTime = Math.max(
            0,
            restoreTimeRef.current
          );
        } catch {}

        restoreTimeRef.current = null;
      }

      audio.removeEventListener(
        'loadedmetadata',
        handleLoadedMetadata
      );
    };

    audio.addEventListener(
      'loadedmetadata',
      handleLoadedMetadata
    );

    if (
      isPlayingRef.current &&
      onlineRef.current
    ) {
      audio
        .play()
        .then(() => {
          setNeedsUserPlay(false);
          setWaitingForNetwork(false);

          lastProgressAtRef.current = Date.now();

          console.info(
            `[RADIO] ▶ PLAYING | ${currentTrack.name}`
          );
        })
        .catch((err) => {
          handlePlaybackFailure(
            'initial_play_failed',
            err
          );
        });
    }

    return () => {
      audio.removeEventListener(
        'loadedmetadata',
        handleLoadedMetadata
      );
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentIndex,
    currentTrack?.url,
  ]);

  // ============================================================
  // 3) PLAY / PAUSE
  // ============================================================

  useEffect(() => {
    isPlayingRef.current = isPlaying;

    if (isPlaying) {
      requestWakeLock();
    } else {
      audioRef.current?.pause();
      releaseWakeLock();
    }

    forceSaveNow();

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // ============================================================
  // 4) AUTOSAVE
  // ============================================================

  useEffect(() => {
    if (!tracks.length) return;

    const interval = window.setInterval(() => {
      if (restoringRef.current) return;

      const now = Date.now();

      if (
        now - lastSaveAtRef.current <
        8000
      ) {
        return;
      }

      lastSaveAtRef.current = now;

      forceSaveNow();
    }, 10000);

    const onBeforeUnload = () => {
      forceSaveNow();
    };

    window.addEventListener(
      'beforeunload',
      onBeforeUnload
    );

    return () => {
      window.clearInterval(interval);

      window.removeEventListener(
        'beforeunload',
        onBeforeUnload
      );
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    tracks,
    playlist,
    currentIndex,
    volume,
    isPlaying,
  ]);

  // ============================================================
  // 5) WATCHDOG
  // ============================================================

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!isPlayingRef.current) return;
      if (!tracksRef.current.length) return;
      if (advancingRef.current) return;

      const audio = audioRef.current;
      if (!audio) return;

      const now = Date.now();

      const stuckMs =
        now - lastProgressAtRef.current;

      if (!onlineRef.current) {
        if (stuckMs > STUCK_AFTER_MS) {
          pendingNextOnReconnectRef.current = true;
          setWaitingForNetwork(true);

          console.warn(
            '[RADIO] Áudio parou durante queda de internet.'
          );
        }

        return;
      }

      if (
        audio.paused &&
        !audio.ended
      ) {
        console.warn(
          '[RADIO] Watchdog detectou áudio pausado inesperadamente.'
        );

        goNext('watchdog_paused');
        return;
      }

      if (stuckMs > STUCK_AFTER_MS) {
        console.warn(
          `[RADIO] Watchdog: sem progresso há ${Math.round(
            stuckMs / 1000
          )}s`
        );

        goNext('watchdog_stuck');
      }
    }, WATCHDOG_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, []);

  // ============================================================
  // 6) ONLINE / OFFLINE
  // ============================================================

  useEffect(() => {
    onlineRef.current = navigator.onLine;

    const onOffline = () => {
      onlineRef.current = false;

      console.warn(
        '[RADIO] 🌐 INTERNET OFFLINE'
      );
    };

    const onOnline = () => {
      onlineRef.current = true;

      console.info(
        '[RADIO] 🌐 INTERNET VOLTOU'
      );

      setWaitingForNetwork(false);

      if (!isPlayingRef.current) return;

      if (
        pendingNextOnReconnectRef.current
      ) {
        pendingNextOnReconnectRef.current = false;

        goNext(
          'internet_reconnected'
        );

        return;
      }

      const audio = audioRef.current;

      if (
        audio &&
        (audio.paused || audio.ended)
      ) {
        goNext(
          'internet_reconnected_audio_stopped'
        );
      }
    };

    window.addEventListener(
      'offline',
      onOffline
    );

    window.addEventListener(
      'online',
      onOnline
    );

    return () => {
      window.removeEventListener(
        'offline',
        onOffline
      );

      window.removeEventListener(
        'online',
        onOnline
      );
    };
  }, []);

  // ============================================================
  // 7) VISIBILITY
  // ============================================================

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) return;
      if (!isPlayingRef.current) return;

      requestWakeLock();
    };

    document.addEventListener(
      'visibilitychange',
      onVisibilityChange
    );

    return () => {
      document.removeEventListener(
        'visibilitychange',
        onVisibilityChange
      );
    };
  }, []);

  // ============================================================
  // EVENTOS DO AUDIO
  // ============================================================

  function handleTimeUpdate() {
    const audio = audioRef.current;

    if (!audio) return;

    const time = audio.currentTime || 0;
    const now = Date.now();

    if (
      time >
      lastKnownTimeRef.current + 0.2
    ) {
      lastKnownTimeRef.current = time;
      lastProgressAtRef.current = now;
    }

    if (
      now - lastSaveAtRef.current >=
      8000
    ) {
      lastSaveAtRef.current = now;

      forceSaveNow();
    }
  }

  function handleEnded() {
    console.info(
      `[RADIO] Faixa terminou | ${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }`
    );

    if (!onlineRef.current) {
      pendingNextOnReconnectRef.current = true;
      setWaitingForNetwork(true);

      return;
    }

    goNext('ended');
  }

  function handleAudioError() {
    const audio = audioRef.current;

    console.error(
      `[RADIO] AUDIO ERROR | code=${
        audio?.error?.code ?? 'unknown'
      }`
    );

    handlePlaybackFailure(
      `audio_error_${
        audio?.error?.code ?? 'unknown'
      }`
    );
  }

  function handleStalled() {
    console.warn(
      `[RADIO] STALLED | ${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }`
    );
  }

  function handleWaiting() {
    console.warn(
      `[RADIO] WAITING | ${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }`
    );
  }

  function handlePlaying() {
    const audio = audioRef.current;

    if (!audio) return;

    lastKnownTimeRef.current =
      audio.currentTime || 0;

    lastProgressAtRef.current =
      Date.now();

    setWaitingForNetwork(false);

    console.info(
      `[RADIO] ▶ PLAYING | ${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }`
    );
  }

  // ============================================================
  // CONTROLES
  // ============================================================

  function handlePlayPause() {
    const audio = audioRef.current;

    if (!audio) return;

    // TOCAR
    if (!isPlayingRef.current) {
      isPlayingRef.current = true;

      setIsPlaying(true);
      setNeedsUserPlay(false);

      requestWakeLock();

      if (!audio.src && currentTrack?.url) {
        audio.src =
          buildAudioUrl(currentTrack.url);

        audio.load();
      }

      audio
        .play()
        .then(() => {
          lastProgressAtRef.current =
            Date.now();

          console.info(
            '[RADIO] Reprodução iniciada pelo usuário.'
          );
        })
        .catch((err) => {
          if (
            isNotAllowedError(err)
          ) {
            handleAutoplayBlocked();
            return;
          }

          handlePlaybackFailure(
            'user_play_failed',
            err
          );
        });

      return;
    }

    // PAUSAR
    isPlayingRef.current = false;

    setIsPlaying(false);
    setNeedsUserPlay(false);

    audio.pause();

    releaseWakeLock();

    forceSaveNow();
  }

  function handleNext() {
    if (!tracksRef.current.length) {
      return;
    }

    isPlayingRef.current = true;
    setIsPlaying(true);

    pendingNextOnReconnectRef.current =
      false;

    goNext('user_next');
  }

  function handlePrev() {
    goPrevious();
  }

  function handleVolumeChange(
    e: ChangeEvent<HTMLInputElement>
  ) {
    const nextVolume =
      Number(e.target.value);

    volumeRef.current =
      nextVolume;

    setVolume(nextVolume);

    if (audioRef.current) {
      audioRef.current.volume =
        nextVolume;
    }
  }

  // ============================================================
  // LOADING
  // ============================================================

  if (loading) {
    return (
      <main className="radio-bg">
        <div className="radio-card">
          <p className="radio-chip">
            Carregando player…
          </p>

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
  // ERRO
  // ============================================================

  if (
    error ||
    !tracks.length
  ) {
    return (
      <main className="radio-bg">
        <div className="radio-card">
          <p className="radio-chip">
            Player
          </p>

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
                <strong>
                  {playlist}
                </strong>
              </small>
            </div>
          </div>
        </div>
      </main>
    );
  }

  // ============================================================
  // PLAYER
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
            <strong>
              {playlist}
            </strong>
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

          {needsUserPlay && (
            <div
              style={{
                marginTop: 12,
                marginBottom: 8,
                textAlign: 'center',
                fontSize: 13,
                opacity: 0.85,
              }}
            >
              O navegador bloqueou o início automático.
              Clique em <strong>Tocar</strong>.
            </div>
          )}

          {waitingForNetwork && (
            <div
              style={{
                marginTop: 12,
                marginBottom: 8,
                textAlign: 'center',
                fontSize: 13,
                opacity: 0.85,
              }}
            >
              Aguardando conexão para continuar a rádio…
            </div>
          )}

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
              {isPlaying
                ? 'Pausar'
                : 'Tocar'}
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
              onChange={
                handleVolumeChange
              }
              style={{
                width: '80%',
              }}
            />
          </div>

          {/* UM ÚNICO PLAYER */}
          <audio
            ref={audioRef}
            preload="auto"
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleEnded}
            onError={handleAudioError}
            onStalled={handleStalled}
            onWaiting={handleWaiting}
            onPlaying={handlePlaying}
          />

          <div className="radio-footer">
            <div className="radio-dot" />

            <span>
              Reprodução contínua enquanto o navegador estiver aberto.
            </span>
          </div>
        </div>
      </div>
    </main>
  );
}