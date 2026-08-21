'use client';

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type SyntheticEvent,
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
  // CONFIGURAÇÕES
  // ============================================================

  const CROSSFADE_SECONDS = 2;
  const FADE_STEP_MS = 60;

  // Se o currentTime não avançar durante esse período,
  // consideramos o player travado.
  const STUCK_AFTER_MS = 12000;

  // Frequência do watchdog.
  const WATCHDOG_INTERVAL_MS = 4000;

  // ============================================================
  // AUDIO A / AUDIO B
  // ============================================================

  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);

  const activeAudioRef = useRef<0 | 1>(0);

  const crossfadeTriggeredRef = useRef(false);
  const fadeTimerRef = useRef<number | null>(null);

  const skipLoadOnIndexChangeRef = useRef(false);

  // ============================================================
  // STATE REFS
  // ============================================================

  const tracksRef = useRef<Track[]>([]);
  const currentIndexRef = useRef(0);
  const isPlayingRef = useRef(true);
  const volumeRef = useRef(1);

  // ============================================================
  // REDE
  // ============================================================

  const onlineRef = useRef(true);

  /*
    Se uma música terminar/travar enquanto estiver offline,
    marcamos que precisamos avançar assim que a internet voltar.
  */
  const pendingAdvanceOnReconnectRef = useRef(false);

  // Evita várias chamadas simultâneas de "próxima faixa".
  const advancingRef = useRef(false);

  // ============================================================
  // WATCHDOG
  // ============================================================

  const lastProgressAtRef = useRef(Date.now());
  const lastKnownTimeRef = useRef(0);

  // ============================================================
  // RESTORE / SAVE
  // ============================================================

  const restoringRef = useRef(true);
  const restoreTimeRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef(0);

  // ============================================================
  // WAKE LOCK
  // ============================================================

  const wakeLockRef = useRef<any | null>(null);

  // ============================================================
  // SINCRONIZA STATE -> REF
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
  }, [volume]);

  // ============================================================
  // HELPERS
  // ============================================================

  function clearFadeTimer() {
    if (fadeTimerRef.current !== null) {
      window.clearInterval(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }
  }

  function getAudioByIndex(index: 0 | 1) {
    return index === 0 ? audioARef.current : audioBRef.current;
  }

  function getActiveAudioEl() {
    return getAudioByIndex(activeAudioRef.current);
  }

  function getInactiveAudioEl() {
    return getAudioByIndex(activeAudioRef.current === 0 ? 1 : 0);
  }

  function setRawVolumes(aVolume: number, bVolume: number) {
    const a = audioARef.current;
    const b = audioBRef.current;

    const master = volumeRef.current;

    if (a) {
      a.volume = Math.max(
        0,
        Math.min(1, aVolume * master)
      );
    }

    if (b) {
      b.volume = Math.max(
        0,
        Math.min(1, bVolume * master)
      );
    }
  }

  function normalizeVolumes() {
    if (activeAudioRef.current === 0) {
      setRawVolumes(1, 0);
    } else {
      setRawVolumes(0, 1);
    }
  }

  function resetAudio(audio: HTMLAudioElement | null) {
    if (!audio) return;

    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audio.currentTime = 0;
    } catch {}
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

    const list = tracksRef.current;

    if (!list.length) return;

    const activeEl = getActiveAudioEl();

    writeSavedState({
      playlist,
      sig: makePlaylistSig(list),
      index: currentIndexRef.current,
      time: activeEl?.currentTime || 0,
      volume: volumeRef.current,
      isPlaying: isPlayingRef.current,
      updatedAt: Date.now(),
    });
  }

  function isNotAllowedError(err: unknown) {
    return (
      err instanceof DOMException &&
      err.name === 'NotAllowedError'
    );
  }

  function handleAutoplayBlocked() {
    console.warn(
      '[RADIO] Autoplay bloqueado pelo navegador. Aguardando clique em Tocar.'
    );

    isPlayingRef.current = false;

    setIsPlaying(false);
    setNeedsUserPlay(true);
  }

  // ============================================================
  // PRÓXIMA FAIXA
  //
  // REGRA PRINCIPAL:
  // UMA FAIXA QUE TRAVOU NÃO É REINICIADA.
  // ============================================================

  function goNextHard(
    reason: string,
    switchAudio = true
  ) {
    const list = tracksRef.current;

    if (!list.length) return;

    /*
      Se não temos internet, NÃO vamos ficar queimando
      as 255 faixas.

      Apenas esperamos a conexão voltar.
    */

    if (!onlineRef.current) {
      console.warn(
        `[RADIO] Sem internet. Próxima faixa ficará pendente | motivo=${reason}`
      );

      pendingAdvanceOnReconnectRef.current = true;

      setWaitingForNetwork(true);

      return;
    }

    if (advancingRef.current) {
      return;
    }

    advancingRef.current = true;

    clearFadeTimer();

    crossfadeTriggeredRef.current = false;
    pendingAdvanceOnReconnectRef.current = false;

    setWaitingForNetwork(false);

    const oldIndex = currentIndexRef.current;
    const nextIndex = (oldIndex + 1) % list.length;

    const oldTrack = list[oldIndex];
    const nextTrack = list[nextIndex];

    console.warn(
      `[RADIO] ⏭ PRÓXIMA FAIXA | motivo=${reason} | "${oldTrack?.name ?? '?'}" -> "${nextTrack?.name ?? '?'}"`
    );

    /*
      Se estamos pulando uma faixa porque ela travou,
      usamos o OUTRO elemento de áudio.

      Assim abandonamos completamente o elemento
      que pode ter entrado em estado ruim.
    */

    if (switchAudio) {
      const oldActive = activeAudioRef.current;
      const newActive: 0 | 1 = oldActive === 0 ? 1 : 0;

      const oldAudio = getAudioByIndex(oldActive);

      resetAudio(oldAudio);

      activeAudioRef.current = newActive;

      normalizeVolumes();
    }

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
  // TRATAMENTO DE FALHA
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
      `[RADIO] Falha de áudio | motivo=${reason} | faixa="${
        tracksRef.current[currentIndexRef.current]?.name ??
        'desconhecida'
      }"`,
      err ?? ''
    );

    /*
      OFFLINE:

      Não pula várias músicas.

      Marca a próxima como pendente e espera.
    */

    if (!onlineRef.current) {
      console.warn(
        '[RADIO] Falha ocorreu sem internet. Aguardando reconexão.'
      );

      pendingAdvanceOnReconnectRef.current = true;

      setWaitingForNetwork(true);

      return;
    }

    /*
      ONLINE:

      A música falhou mesmo existindo conexão.

      ABANDONA a faixa.

      Não reinicia a mesma música.
    */

    goNextHard(
      reason,
      true
    );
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

        activeAudioRef.current = 0;

        crossfadeTriggeredRef.current = false;
        pendingAdvanceOnReconnectRef.current = false;
        advancingRef.current = false;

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

    return () => {
      clearFadeTimer();
    };
  }, [urlPlaylist]);

  const currentTrack = tracks[currentIndex];

  // ============================================================
  // 2) CARREGA A FAIXA ATUAL
  // ============================================================

  useEffect(() => {
    if (!currentTrack?.url) return;

    currentIndexRef.current = currentIndex;

    const activeEl = getActiveAudioEl();
    const inactiveEl = getInactiveAudioEl();

    if (!activeEl || !inactiveEl) return;

    /*
      Quando a mudança veio de um crossfade já concluído,
      a próxima música já está tocando.

      Não recarrega.
    */

    if (skipLoadOnIndexChangeRef.current) {
      skipLoadOnIndexChangeRef.current = false;

      crossfadeTriggeredRef.current = false;

      normalizeVolumes();

      lastKnownTimeRef.current =
        activeEl.currentTime || 0;

      lastProgressAtRef.current =
        Date.now();

      forceSaveNow();

      return;
    }

    clearFadeTimer();

    crossfadeTriggeredRef.current = false;

    /*
      Limpa o inativo.
    */

    resetAudio(inactiveEl);

    /*
      Prepara o ativo com a música nova.
    */

    resetAudio(activeEl);

    activeEl.src =
      buildAudioUrl(currentTrack.url);

    activeEl.preload = 'auto';
    activeEl.load();

    normalizeVolumes();

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    const onLoadedMetadata = () => {
      if (restoreTimeRef.current !== null) {
        try {
          activeEl.currentTime = Math.max(
            0,
            restoreTimeRef.current
          );
        } catch {}

        restoreTimeRef.current = null;
      }

      activeEl.removeEventListener(
        'loadedmetadata',
        onLoadedMetadata
      );
    };

    activeEl.addEventListener(
      'loadedmetadata',
      onLoadedMetadata
    );

    if (
      isPlayingRef.current &&
      onlineRef.current
    ) {
      activeEl
        .play()
        .then(() => {
          setNeedsUserPlay(false);
          setWaitingForNetwork(false);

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
      activeEl.removeEventListener(
        'loadedmetadata',
        onLoadedMetadata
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

    if (!isPlaying) {
      audioARef.current?.pause();
      audioBRef.current?.pause();

      releaseWakeLock();

      forceSaveNow();

      return;
    }

    requestWakeLock();

    forceSaveNow();

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // ============================================================
  // 4) VOLUME
  // ============================================================

  useEffect(() => {
    volumeRef.current = volume;

    if (fadeTimerRef.current !== null) {
      return;
    }

    normalizeVolumes();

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
  // 6) CROSSFADE
  // ============================================================

  function maybeCrossfade() {
    const list = tracksRef.current;

    if (!list.length) return;

    if (crossfadeTriggeredRef.current) {
      return;
    }

    if (!isPlayingRef.current) {
      return;
    }

    if (!onlineRef.current) {
      return;
    }

    const activeIndex =
      activeAudioRef.current;

    const inactiveIndex: 0 | 1 =
      activeIndex === 0 ? 1 : 0;

    const activeEl =
      getAudioByIndex(activeIndex);

    const inactiveEl =
      getAudioByIndex(inactiveIndex);

    if (!activeEl || !inactiveEl) {
      return;
    }

    const duration = activeEl.duration;
    const current = activeEl.currentTime;

    if (
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      return;
    }

    const timeLeft = duration - current;

    if (timeLeft > CROSSFADE_SECONDS) {
      return;
    }

    crossfadeTriggeredRef.current = true;

    clearFadeTimer();

    const nextIndex =
      (currentIndexRef.current + 1) %
      list.length;

    const nextTrack =
      list[nextIndex];

    if (!nextTrack?.url) {
      crossfadeTriggeredRef.current = false;
      return;
    }

    resetAudio(inactiveEl);

    inactiveEl.src =
      buildAudioUrl(nextTrack.url);

    inactiveEl.preload = 'auto';

    inactiveEl.load();

    if (activeIndex === 0) {
      setRawVolumes(1, 0);
    } else {
      setRawVolumes(0, 1);
    }

    inactiveEl
      .play()
      .then(() => {
        const steps = Math.max(
          1,
          Math.round(
            (CROSSFADE_SECONDS * 1000) /
              FADE_STEP_MS
          )
        );

        let step = 0;

        fadeTimerRef.current =
          window.setInterval(() => {
            step++;

            const t = step / steps;

            const outVolume = 1 - t;
            const inVolume = t;

            if (activeIndex === 0) {
              setRawVolumes(
                outVolume,
                inVolume
              );
            } else {
              setRawVolumes(
                inVolume,
                outVolume
              );
            }

            if (step >= steps) {
              clearFadeTimer();

              /*
                Novo áudio vira oficialmente ativo.
              */

              activeAudioRef.current =
                inactiveIndex;

              resetAudio(activeEl);

              currentIndexRef.current =
                nextIndex;

              skipLoadOnIndexChangeRef.current =
                true;

              lastKnownTimeRef.current =
                inactiveEl.currentTime || 0;

              lastProgressAtRef.current =
                Date.now();

              setCurrentIndex(nextIndex);

              crossfadeTriggeredRef.current =
                false;

              console.info(
                `[RADIO] Crossfade concluído -> ${nextTrack.name}`
              );
            }
          }, FADE_STEP_MS);
      })
      .catch((err) => {
        console.error(
          `[RADIO] Próxima faixa falhou no crossfade: "${nextTrack.name}"`,
          err
        );

        clearFadeTimer();

        crossfadeTriggeredRef.current =
          false;

        /*
          Se ficou offline durante o crossfade:
          apenas espera.

          NÃO reinicia a faixa atual.
          NÃO fica pulando dezenas de músicas.
        */

        if (!onlineRef.current) {
          pendingAdvanceOnReconnectRef.current =
            true;

          setWaitingForNetwork(true);

          return;
        }

        /*
          Se ainda estamos online, a faixa atual
          pode continuar normalmente.

          Quando ela terminar, o evento ended
          tentará avançar.
        */
      });
  }

  // ============================================================
  // TIME UPDATE
  // ============================================================

  function handleTimeUpdate(
    e: SyntheticEvent<HTMLAudioElement>
  ) {
    const activeEl =
      getActiveAudioEl();

    if (
      e.currentTarget !== activeEl
    ) {
      return;
    }

    maybeCrossfade();

    const time =
      activeEl.currentTime || 0;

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
      if (!isPlayingRef.current) {
        return;
      }

      if (!tracksRef.current.length) {
        return;
      }

      if (advancingRef.current) {
        return;
      }

      const activeEl =
        getActiveAudioEl();

      if (!activeEl) return;

      const now = Date.now();

      const stuckMs =
        now - lastProgressAtRef.current;

      /*
        OFFLINE:

        Não faz recovery nem troca de música
        imediatamente.

        Se realmente parar, marca avanço pendente.
      */

      if (!onlineRef.current) {
        if (
          stuckMs > STUCK_AFTER_MS
        ) {
          pendingAdvanceOnReconnectRef.current =
            true;

          setWaitingForNetwork(true);

          console.warn(
            '[RADIO] Áudio parou durante queda de internet. Aguardando reconexão.'
          );
        }

        return;
      }

      /*
        ONLINE mas sem progresso:
        abandona a música.
      */

      if (
        stuckMs > STUCK_AFTER_MS
      ) {
        console.warn(
          `[RADIO] Watchdog: áudio sem progresso há ${Math.round(
            stuckMs / 1000
          )}s`
        );

        goNextHard(
          'watchdog_stuck',
          true
        );
      }
    }, WATCHDOG_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 8) EVENTOS DOS <audio>
  // ============================================================

  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    const onEnded = (e: Event) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      if (
        crossfadeTriggeredRef.current
      ) {
        return;
      }

      console.info(
        `[RADIO] Faixa terminou | ${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ?? 'desconhecida'
        }`
      );

      /*
        Se acabou offline:
        espera conexão voltar.

        Não repete.
      */

      if (!onlineRef.current) {
        pendingAdvanceOnReconnectRef.current =
          true;

        setWaitingForNetwork(true);

        console.warn(
          '[RADIO] Faixa terminou sem internet. Próxima aguardando reconexão.'
        );

        return;
      }

      goNextHard(
        'ended',
        true
      );
    };

    const onError = (e: Event) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      const mediaError =
        activeEl.error;

      handlePlaybackFailure(
        `audio_error_${
          mediaError?.code ??
          'unknown'
        }`
      );
    };

    const onStalled = (e: Event) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      console.warn(
        `[RADIO] STALLED | ${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }`
      );

      /*
        Stalled pode ser curto.

        Não pula imediatamente.

        Watchdog decide depois de 12 segundos.
      */
    };

    const onWaiting = (e: Event) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      console.warn(
        `[RADIO] WAITING | ${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }`
      );
    };

    const onPlaying = (e: Event) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      lastKnownTimeRef.current =
        activeEl.currentTime || 0;

      lastProgressAtRef.current =
        Date.now();

      setWaitingForNetwork(false);

      console.info(
        `[RADIO] ▶ PLAYING | ${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }`
      );
    };

    a.addEventListener(
      'ended',
      onEnded
    );

    b.addEventListener(
      'ended',
      onEnded
    );

    a.addEventListener(
      'error',
      onError
    );

    b.addEventListener(
      'error',
      onError
    );

    a.addEventListener(
      'stalled',
      onStalled
    );

    b.addEventListener(
      'stalled',
      onStalled
    );

    a.addEventListener(
      'waiting',
      onWaiting
    );

    b.addEventListener(
      'waiting',
      onWaiting
    );

    a.addEventListener(
      'playing',
      onPlaying
    );

    b.addEventListener(
      'playing',
      onPlaying
    );

    return () => {
      a.removeEventListener(
        'ended',
        onEnded
      );

      b.removeEventListener(
        'ended',
        onEnded
      );

      a.removeEventListener(
        'error',
        onError
      );

      b.removeEventListener(
        'error',
        onError
      );

      a.removeEventListener(
        'stalled',
        onStalled
      );

      b.removeEventListener(
        'stalled',
        onStalled
      );

      a.removeEventListener(
        'waiting',
        onWaiting
      );

      b.removeEventListener(
        'waiting',
        onWaiting
      );

      a.removeEventListener(
        'playing',
        onPlaying
      );

      b.removeEventListener(
        'playing',
        onPlaying
      );
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 9) INTERNET ONLINE / OFFLINE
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

      if (!isPlayingRef.current) {
        return;
      }

      /*
        Se uma faixa terminou/travou durante a queda:

        VAI PARA A PRÓXIMA.

        NÃO volta para a anterior.
      */

      if (
        pendingAdvanceOnReconnectRef.current
      ) {
        pendingAdvanceOnReconnectRef.current =
          false;

        lastProgressAtRef.current =
          Date.now();

        goNextHard(
          'internet_reconnected',
          true
        );

        return;
      }

      /*
        Se não havia falha pendente,
        mas o áudio atual está parado:
        também avança.

        Não reinicia a mesma.
      */

      const activeEl =
        getActiveAudioEl();

      if (
        activeEl &&
        (
          activeEl.ended ||
          activeEl.paused
        )
      ) {
        goNextHard(
          'internet_reconnected_audio_stopped',
          true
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

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 10) VISIBILITY
  // ============================================================

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) {
        return;
      }

      if (!isPlayingRef.current) {
        return;
      }

      requestWakeLock();

      /*
        Não força play da mesma música se ela
        ficou quebrada.

        Watchdog/rede cuidam disso.
      */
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
  // CONTROLES
  // ============================================================

  function handlePlayPause() {
    /*
      TOCAR
    */

    if (!isPlayingRef.current) {
      setNeedsUserPlay(false);

      isPlayingRef.current = true;
      setIsPlaying(true);

      requestWakeLock();

      const activeEl =
        getActiveAudioEl();

      if (!activeEl) return;

      if (!activeEl.src && currentTrack?.url) {
        activeEl.src =
          buildAudioUrl(
            currentTrack.url
          );

        activeEl.load();
      }

      activeEl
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

    audioARef.current?.pause();
    audioBRef.current?.pause();

    releaseWakeLock();

    forceSaveNow();
  }

  function handleNext() {
    if (!tracksRef.current.length) {
      return;
    }

    forceSaveNow();

    isPlayingRef.current = true;
    setIsPlaying(true);

    pendingAdvanceOnReconnectRef.current =
      false;

    goNextHard(
      'user_next',
      true
    );
  }

  function handlePrev() {
    const list =
      tracksRef.current;

    if (!list.length) {
      return;
    }

    if (!onlineRef.current) {
      return;
    }

    forceSaveNow();

    clearFadeTimer();

    crossfadeTriggeredRef.current =
      false;

    pendingAdvanceOnReconnectRef.current =
      false;

    const oldActive =
      activeAudioRef.current;

    const newActive: 0 | 1 =
      oldActive === 0 ? 1 : 0;

    resetAudio(
      getAudioByIndex(oldActive)
    );

    activeAudioRef.current =
      newActive;

    normalizeVolumes();

    const prevIndex =
      currentIndexRef.current - 1 < 0
        ? list.length - 1
        : currentIndexRef.current - 1;

    currentIndexRef.current =
      prevIndex;

    setCurrentIndex(prevIndex);

    isPlayingRef.current = true;
    setIsPlaying(true);

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current =
      Date.now();
  }

  function handleVolumeChange(
    e: ChangeEvent<HTMLInputElement>
  ) {
    const nextVolume =
      Number(e.target.value);

    volumeRef.current =
      nextVolume;

    setVolume(nextVolume);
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

          {/* AUDIO A */}
          <audio
            ref={audioARef}
            onTimeUpdate={
              handleTimeUpdate
            }
            preload="auto"
          />

          {/* AUDIO B */}
          <audio
            ref={audioBRef}
            onTimeUpdate={
              handleTimeUpdate
            }
            preload="auto"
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