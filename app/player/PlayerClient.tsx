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

const STORAGE_KEY = 'radio_state_v1';

const WATCHDOG_INTERVAL_MS = 4000;
const STUCK_AFTER_MS = 12000;

type Track = {
  id: string;
  name: string;
  url: string;
  type: string;
  active: boolean;
  playlist: string;
  sort_order?: number | null;
};

function buildAudioUrl(path: string) {
  if (!path) return '';

  if (/^https?:\/\//i.test(path)) {
    return path;
  }

  return `${AUDIO_BASE}/${path.replace(/^\/+/, '')}`;
}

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
  // PLAYER
  //
  // IMPORTANTE:
  // Cada música recebe uma NOVA instância de Audio().
  // Nunca reutilizamos a instância da faixa anterior.
  // ============================================================

  const audioRef = useRef<HTMLAudioElement | null>(null);

  /*
    Cada player recebe uma geração.

    Eventos atrasados de players antigos são ignorados.
  */
  const audioGenerationRef = useRef(0);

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
  // STATE -> REF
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
  // WAKE LOCK
  // ============================================================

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

  // ============================================================
  // SAVE
  // ============================================================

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

  // ============================================================
  // DESTRÓI O PLAYER ATUAL
  // ============================================================

  function destroyCurrentAudio() {
    /*
      Invalida imediatamente todos os eventos
      pertencentes ao player anterior.
    */

    audioGenerationRef.current += 1;

    const oldAudio = audioRef.current;

    audioRef.current = null;

    if (!oldAudio) return;

    try {
      oldAudio.pause();

      /*
        Removendo SRC + load() fazemos o Chromium
        abandonar a sessão de mídia anterior.
      */

      oldAudio.removeAttribute('src');
      oldAudio.load();
    } catch {}
  }

  // ============================================================
  // AUTOPLAY
  // ============================================================

  function isNotAllowedError(err: unknown) {
    return (
      err instanceof DOMException &&
      err.name === 'NotAllowedError'
    );
  }

  function handleAutoplayBlocked() {
    console.warn(
      '[RADIO] Autoplay bloqueado. Clique em Tocar.'
    );

    isPlayingRef.current = false;

    setIsPlaying(false);
    setNeedsUserPlay(true);
  }

  // ============================================================
  // PRÓXIMA
  // ============================================================

  function goNext(reason: string) {
    const list = tracksRef.current;

    if (!list.length) return;

    /*
      Se está offline não vamos consumir
      toda a playlist tentando arquivos.
    */

    if (!onlineRef.current) {
      pendingNextOnReconnectRef.current = true;

      setWaitingForNetwork(true);

      console.warn(
        `[RADIO] Sem internet. Aguardando reconexão | ${reason}`
      );

      return;
    }

    if (advancingRef.current) {
      return;
    }

    advancingRef.current = true;

    const oldIndex = currentIndexRef.current;
    const nextIndex = (oldIndex + 1) % list.length;

    console.warn(
      `[RADIO] ⏭ PRÓXIMA | ${reason} | ` +
        `"${list[oldIndex]?.name ?? '?'}" -> ` +
        `"${list[nextIndex]?.name ?? '?'}"`
    );

    pendingNextOnReconnectRef.current = false;

    setWaitingForNetwork(false);

    /*
      DESTRÓI o player anterior antes
      de mudar a faixa.
    */

    destroyCurrentAudio();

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
    }, 400);
  }

  // ============================================================
  // ANTERIOR
  // ============================================================

  function goPrevious() {
    const list = tracksRef.current;

    if (!list.length) return;
    if (!onlineRef.current) return;

    const previousIndex =
      currentIndexRef.current - 1 < 0
        ? list.length - 1
        : currentIndexRef.current - 1;

    destroyCurrentAudio();

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    currentIndexRef.current = previousIndex;

    setCurrentIndex(previousIndex);

    isPlayingRef.current = true;
    setIsPlaying(true);
  }

  // ============================================================
  // ERRO DE REPRODUÇÃO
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
      `[RADIO] ❌ FALHA | ${reason} | faixa="${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }"`,
      err ?? ''
    );

    if (!onlineRef.current) {
      pendingNextOnReconnectRef.current = true;

      setWaitingForNetwork(true);

      return;
    }

    /*
      Não tenta ressuscitar a mesma faixa.
    */

    window.setTimeout(() => {
      goNext(reason);
    }, 500);
  }

  // ============================================================
  // CRIA UM PLAYER COMPLETAMENTE NOVO
  // ============================================================

  function createFreshAudio(
    track: Track,
    restoreTime: number | null = null
  ) {
    /*
      Mata qualquer player anterior primeiro.
    */

    destroyCurrentAudio();

    /*
      Nova geração.
    */

    const generation =
      audioGenerationRef.current + 1;

    audioGenerationRef.current = generation;

    /*
      NOVO objeto HTMLAudioElement.

      Não existe reaproveitamento.
    */

    const audio = new Audio();

    audioRef.current = audio;

    audio.preload = 'auto';
    audio.volume = volumeRef.current;

    /*
      Importante para requests CORS da Bunny.
    */

    audio.crossOrigin = 'anonymous';

    audio.src = buildAudioUrl(track.url);

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    function isCurrentAudio() {
      return (
        audioGenerationRef.current === generation &&
        audioRef.current === audio
      );
    }

    // ----------------------------------------------------------
    // METADATA
    // ----------------------------------------------------------

    audio.addEventListener(
      'loadedmetadata',
      () => {
        if (!isCurrentAudio()) return;

        if (
          restoreTime !== null &&
          restoreTime > 0 &&
          Number.isFinite(audio.duration) &&
          restoreTime < audio.duration - 2
        ) {
          try {
            audio.currentTime = restoreTime;
          } catch {}
        }
      }
    );

    // ----------------------------------------------------------
    // PLAYING
    // ----------------------------------------------------------

    audio.addEventListener(
      'playing',
      () => {
        if (!isCurrentAudio()) return;

        lastKnownTimeRef.current =
          audio.currentTime || 0;

        lastProgressAtRef.current =
          Date.now();

        setWaitingForNetwork(false);

        console.info(
          `[RADIO] ▶ PLAYING | ${track.name} | player ${generation}`
        );
      }
    );

    // ----------------------------------------------------------
    // TIME UPDATE
    // ----------------------------------------------------------

    audio.addEventListener(
      'timeupdate',
      () => {
        if (!isCurrentAudio()) return;

        const time =
          audio.currentTime || 0;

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
    );

    // ----------------------------------------------------------
    // ENDED
    // ----------------------------------------------------------

    audio.addEventListener(
      'ended',
      () => {
        if (!isCurrentAudio()) return;

        console.info(
          `[RADIO] ✅ TERMINOU | ${track.name}`
        );

        if (!onlineRef.current) {
          pendingNextOnReconnectRef.current = true;

          setWaitingForNetwork(true);

          return;
        }

        goNext('ended');
      }
    );

    // ----------------------------------------------------------
    // ERROR
    // ----------------------------------------------------------

    audio.addEventListener(
      'error',
      () => {
        if (!isCurrentAudio()) return;

        console.error(
          `[RADIO] AUDIO ERROR | code=${
            audio.error?.code ?? 'unknown'
          } | ${track.name}`
        );

        handlePlaybackFailure(
          `audio_error_${
            audio.error?.code ?? 'unknown'
          }`
        );
      }
    );

    // ----------------------------------------------------------
    // STALLED
    // ----------------------------------------------------------

    audio.addEventListener(
      'stalled',
      () => {
        if (!isCurrentAudio()) return;

        console.warn(
          `[RADIO] STALLED | ${track.name}`
        );
      }
    );

    // ----------------------------------------------------------
    // WAITING
    // ----------------------------------------------------------

    audio.addEventListener(
      'waiting',
      () => {
        if (!isCurrentAudio()) return;

        console.warn(
          `[RADIO] WAITING | ${track.name}`
        );
      }
    );

    audio.load();

    /*
      Se a rádio deveria estar tocando,
      inicia o player NOVO.
    */

    if (
      isPlayingRef.current &&
      onlineRef.current
    ) {
      audio
        .play()
        .then(() => {
          if (!isCurrentAudio()) return;

          setNeedsUserPlay(false);
        })
        .catch((err) => {
          if (!isCurrentAudio()) return;

          handlePlaybackFailure(
            'fresh_audio_play_failed',
            err
          );
        });
    }

    return audio;
  }

  // ============================================================
  // CARREGA PLAYLIST
  // ============================================================

  useEffect(() => {
    async function load() {
      setLoading(true);
      setError(null);

      restoringRef.current = true;

      try {
        onlineRef.current =
          navigator.onLine;

        let activePlaylist =
          urlPlaylist || '';

        if (!activePlaylist) {
          const { data: config } =
            await supabase
              .from('store_config')
              .select('current_playlist')
              .eq('id', 1)
              .single();

          activePlaylist =
            config?.current_playlist ??
            'loja';
        }

        setPlaylist(activePlaylist);

        const {
          data,
          error: tracksError,
        } = await supabase
          .from('tracks')
          .select('*')
          .eq('active', true)
          .eq(
            'playlist',
            activePlaylist
          )
          .order('sort_order', {
            ascending: true,
          })
          .order('created_at', {
            ascending: true,
          });

        if (tracksError) {
          throw tracksError;
        }

        const list =
          (data || []) as Track[];

        tracksRef.current = list;
        setTracks(list);

        const saved =
          readSavedState();

        const sig =
          makePlaylistSig(list);

        if (
          saved &&
          saved.playlist === activePlaylist &&
          saved.sig === sig &&
          typeof saved.index === 'number' &&
          saved.index >= 0 &&
          saved.index < list.length
        ) {
          if (
            typeof saved.volume ===
            'number'
          ) {
            volumeRef.current =
              saved.volume;

            setVolume(
              saved.volume
            );
          }

          if (
            typeof saved.isPlaying ===
            'boolean'
          ) {
            isPlayingRef.current =
              saved.isPlaying;

            setIsPlaying(
              saved.isPlaying
            );
          }

          restoreTimeRef.current =
            typeof saved.time ===
            'number'
              ? saved.time
              : 0;

          currentIndexRef.current =
            saved.index;

          setCurrentIndex(
            saved.index
          );
        } else {
          restoreTimeRef.current = null;

          currentIndexRef.current = 0;
          setCurrentIndex(0);
        }

        window.setTimeout(() => {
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

        window.setTimeout(() => {
          restoringRef.current = false;
        }, 0);
      } finally {
        setLoading(false);
      }
    }

    load();

    return () => {
      destroyCurrentAudio();
    };
  }, [urlPlaylist]);

  const currentTrack =
    tracks[currentIndex];

  // ============================================================
  // CRIA PLAYER NOVO A CADA MÚSICA
  // ============================================================

  useEffect(() => {
    if (!currentTrack?.url) return;

    currentIndexRef.current =
      currentIndex;

    const savedTime =
      restoreTimeRef.current;

    restoreTimeRef.current = null;

    console.info(
      `[RADIO] 🆕 NOVO PLAYER | faixa=${currentTrack.name}`
    );

    createFreshAudio(
      currentTrack,
      savedTime
    );

    return () => {
      /*
        Quando currentIndex muda,
        destrói completamente o player anterior.
      */

      destroyCurrentAudio();
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentIndex,
    currentTrack?.url,
  ]);

  // ============================================================
  // WATCHDOG
  // ============================================================

  useEffect(() => {
    const interval =
      window.setInterval(() => {
        if (
          !isPlayingRef.current
        ) {
          return;
        }

        if (
          !tracksRef.current.length
        ) {
          return;
        }

        if (
          advancingRef.current
        ) {
          return;
        }

        const audio =
          audioRef.current;

        if (!audio) return;

        const now = Date.now();

        const stuckMs =
          now -
          lastProgressAtRef.current;

        /*
          Offline:
          apenas espera.
        */

        if (!onlineRef.current) {
          if (
            stuckMs >
            STUCK_AFTER_MS
          ) {
            pendingNextOnReconnectRef.current =
              true;

            setWaitingForNetwork(
              true
            );
          }

          return;
        }

        /*
          O navegador colocou o áudio em pause
          sem o usuário pedir.
        */

        if (
          audio.paused &&
          !audio.ended
        ) {
          console.warn(
            '[RADIO] Watchdog: player pausado inesperadamente.'
          );

          goNext(
            'watchdog_paused'
          );

          return;
        }

        /*
          currentTime deixou de avançar.
        */

        if (
          stuckMs >
          STUCK_AFTER_MS
        ) {
          console.warn(
            `[RADIO] Watchdog: sem progresso há ${Math.round(
              stuckMs / 1000
            )}s`
          );

          goNext(
            'watchdog_stuck'
          );
        }
      },
      WATCHDOG_INTERVAL_MS
    );

    return () => {
      window.clearInterval(
        interval
      );
    };
  }, []);

  // ============================================================
  // ONLINE / OFFLINE
  // ============================================================

  useEffect(() => {
    onlineRef.current =
      navigator.onLine;

    const onOffline = () => {
      onlineRef.current = false;

      console.warn(
        '[RADIO] 🌐 INTERNET OFFLINE'
      );
    };

    const onOnline = () => {
      onlineRef.current = true;

      setWaitingForNetwork(false);

      console.info(
        '[RADIO] 🌐 INTERNET VOLTOU'
      );

      if (
        !isPlayingRef.current
      ) {
        return;
      }

      if (
        pendingNextOnReconnectRef.current
      ) {
        pendingNextOnReconnectRef.current =
          false;

        goNext(
          'internet_reconnected'
        );

        return;
      }

      const audio =
        audioRef.current;

      if (
        !audio ||
        audio.paused ||
        audio.ended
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
  // VISIBILITY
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
  // AUTOSAVE
  // ============================================================

  useEffect(() => {
    if (!tracks.length) return;

    const interval =
      window.setInterval(() => {
        if (
          restoringRef.current
        ) {
          return;
        }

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
      window.clearInterval(
        interval
      );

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
  // PLAY / PAUSE
  // ============================================================

  function handlePlayPause() {
    /*
      TOCAR
    */

    if (!isPlayingRef.current) {
      isPlayingRef.current = true;

      setIsPlaying(true);
      setNeedsUserPlay(false);

      requestWakeLock();

      let audio =
        audioRef.current;

      /*
        Se não existe player, cria um novo.
      */

      if (
        !audio &&
        tracksRef.current[
          currentIndexRef.current
        ]
      ) {
        audio =
          createFreshAudio(
            tracksRef.current[
              currentIndexRef.current
            ]
          );
      }

      if (!audio) return;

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

    /*
      PAUSAR
    */

    isPlayingRef.current = false;

    setIsPlaying(false);
    setNeedsUserPlay(false);

    audioRef.current?.pause();

    releaseWakeLock();

    forceSaveNow();
  }

  // ============================================================
  // NEXT / PREVIOUS
  // ============================================================

  function handleNext() {
    if (
      !tracksRef.current.length
    ) {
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

  // ============================================================
  // VOLUME
  // ============================================================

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
  // ERROR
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
  // UI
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
              {
                tracks[
                  currentIndex
                ]?.name
              }
            </p>

            <p className="radio-track-meta">
              Faixa{' '}
              {currentIndex + 1}{' '}
              de {tracks.length}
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