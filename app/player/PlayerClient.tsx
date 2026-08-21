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

  const [needsUserPlay, setNeedsUserPlay] = useState(false);

  // ============================================================
  // CONFIGURAÇÕES
  // ============================================================

  const CROSSFADE_SECONDS = 2;
  const FADE_STEP_MS = 60;

  // Se ficar sem progresso por este tempo, watchdog intervém.
  const STUCK_AFTER_MS = 12000;

  // Watchdog verifica a cada 4 segundos.
  const WATCHDOG_INTERVAL_MS = 4000;

  // Tenta a mesma faixa até 3 vezes.
  // Depois pula para a próxima.
  const MAX_RECOVERY_ATTEMPTS = 3;

  // Quanto tempo esperamos um áudio ficar pronto em cada tentativa.
  const AUDIO_READY_TIMEOUT_MS = 8000;

  // ============================================================
  // ÁUDIOS / CROSSFADE
  // ============================================================

  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);

  const activeAudioRef = useRef<0 | 1>(0);

  const crossfadeTriggeredRef = useRef(false);
  const fadeTimerRef = useRef<number | null>(null);

  // Quando o crossfade já carregou a próxima faixa no outro áudio,
  // evita recarregar tudo ao atualizar currentIndex.
  const skipLoadOnIndexChangeRef = useRef(false);

  // ============================================================
  // ESTADO SALVO
  // ============================================================

  const restoringRef = useRef(true);
  const restoreTimeRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef(0);

  // ============================================================
  // WATCHDOG
  // ============================================================

  const lastProgressAtRef = useRef(Date.now());
  const lastKnownTimeRef = useRef(0);

  // ============================================================
  // RECOVERY
  // ============================================================

  const recoveringRef = useRef(false);
  const recoveryAttemptsRef = useRef(0);
  const recoveryTimerRef = useRef<number | null>(null);

  // Impede que eventos de pause provocados pelo próprio sistema
  // sejam interpretados como falha.
  const internalPauseRef = useRef(false);

  // ============================================================
  // REFS DO ESTADO
  // ============================================================

  const tracksRef = useRef<Track[]>([]);
  const currentIndexRef = useRef(0);
  const isPlayingRef = useRef(true);
  const volumeRef = useRef(1);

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

  function clearRecoveryTimer() {
    if (recoveryTimerRef.current !== null) {
      window.clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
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

  function setRawVolumes(aVol: number, bVol: number) {
    const a = audioARef.current;
    const b = audioBRef.current;

    const masterVolume = volumeRef.current;

    if (a) {
      a.volume = Math.max(
        0,
        Math.min(1, aVol * masterVolume)
      );
    }

    if (b) {
      b.volume = Math.max(
        0,
        Math.min(1, bVol * masterVolume)
      );
    }
  }

  function normalizeVolumes() {
    const active = activeAudioRef.current;

    if (active === 0) {
      setRawVolumes(1, 0);
    } else {
      setRawVolumes(0, 1);
    }
  }

  function resetAudioElement(audio: HTMLAudioElement) {
    try {
      internalPauseRef.current = true;

      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audio.currentTime = 0;
    } catch {}

    window.setTimeout(() => {
      internalPauseRef.current = false;
    }, 0);
  }

  function forceSaveNow() {
    if (restoringRef.current) return;

    const list = tracksRef.current;

    if (!list.length) return;

    const activeEl = getActiveAudioEl();

    if (!activeEl) return;

    writeSavedState({
      playlist,
      sig: makePlaylistSig(list),
      index: currentIndexRef.current,
      time: activeEl.currentTime || 0,
      volume: volumeRef.current,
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
      wakeLockRef.current =
        await navigator.wakeLock.request('screen');

      wakeLockRef.current.addEventListener(
        'release',
        () => {
          wakeLockRef.current = null;
        }
      );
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

  function isNotAllowedError(err: unknown) {
    return (
      err instanceof DOMException &&
      err.name === 'NotAllowedError'
    );
  }

  function handleNotAllowedError() {
    console.warn(
      '[RADIO] Autoplay bloqueado pelo navegador. Aguardando clique em Tocar.'
    );

    clearRecoveryTimer();

    recoveringRef.current = false;
    recoveryAttemptsRef.current = 0;

    isPlayingRef.current = false;

    setIsPlaying(false);
    setNeedsUserPlay(true);
  }

  function handlePlayError(
    err: unknown,
    reason: string
  ) {
    if (isNotAllowedError(err)) {
      handleNotAllowedError();
      return;
    }

    console.error(
      `[RADIO] Falha de reprodução | motivo=${reason}`,
      err
    );

    recoverPlayback(reason);
  }

  // ============================================================
  // ESPERA ÁUDIO FICAR PRONTO
  // ============================================================

  function waitForAudioReady(
    audio: HTMLAudioElement
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let finished = false;

      const cleanup = () => {
        audio.removeEventListener(
          'canplay',
          handleReady
        );

        audio.removeEventListener(
          'loadedmetadata',
          handleReady
        );

        audio.removeEventListener(
          'error',
          handleError
        );

        window.clearTimeout(timeout);
      };

      const finishResolve = () => {
        if (finished) return;

        finished = true;
        cleanup();
        resolve();
      };

      const finishReject = (
        reason: string
      ) => {
        if (finished) return;

        finished = true;
        cleanup();

        reject(new Error(reason));
      };

      const handleReady = () => {
        finishResolve();
      };

      const handleError = () => {
        finishReject(
          `MediaError ${
            audio.error?.code ?? 'unknown'
          }`
        );
      };

      const timeout = window.setTimeout(
        () => {
          finishReject(
            'Timeout aguardando áudio ficar pronto'
          );
        },
        AUDIO_READY_TIMEOUT_MS
      );

      audio.addEventListener(
        'canplay',
        handleReady
      );

      audio.addEventListener(
        'loadedmetadata',
        handleReady
      );

      audio.addEventListener(
        'error',
        handleError
      );

      if (audio.readyState >= 2) {
        finishResolve();
      }
    });
  }

  // ============================================================
  // PRÓXIMA FAIXA
  // ============================================================

  function goNextHard(reason = 'next') {
    const list = tracksRef.current;

    if (!list.length) return;

    const oldIndex = currentIndexRef.current;
    const nextIndex =
      (oldIndex + 1) % list.length;

    console.warn(
      `[RADIO] Pulando faixa | motivo=${reason} | atual="${
        list[oldIndex]?.name ?? 'desconhecida'
      }" | próxima="${
        list[nextIndex]?.name ?? 'desconhecida'
      }"`
    );

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current = false;
    recoveringRef.current = false;
    recoveryAttemptsRef.current = 0;

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    currentIndexRef.current = nextIndex;

    setCurrentIndex(nextIndex);

    if (!isPlayingRef.current) {
      isPlayingRef.current = true;
      setIsPlaying(true);
    }
  }

  // ============================================================
  // RECOVERY V2
  //
  // O ponto principal desta versão:
  //
  // Se Audio A falhou:
  //   -> NÃO tenta ressuscitar Audio A.
  //   -> prepara Audio B.
  //   -> troca o player ativo.
  //
  // Se B falhar:
  //   -> próxima tentativa usa A.
  //
  // ============================================================

  async function recoverPlayback(
    reason: string
  ) {
    if (!isPlayingRef.current) return;

    if (recoveringRef.current) {
      console.warn(
        `[RADIO] Recovery já em andamento. Ignorando evento: ${reason}`
      );

      return;
    }

    const list = tracksRef.current;
    const index = currentIndexRef.current;
    const track = list[index];

    if (!track?.url) {
      goNextHard('track_sem_url');
      return;
    }

    const oldActiveIndex =
      activeAudioRef.current;

    const newActiveIndex: 0 | 1 =
      oldActiveIndex === 0 ? 1 : 0;

    const oldAudio =
      getAudioByIndex(oldActiveIndex);

    const newAudio =
      getAudioByIndex(newActiveIndex);

    if (!oldAudio || !newAudio) return;

    recoveringRef.current = true;

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current = false;

    recoveryAttemptsRef.current += 1;

    const attempt =
      recoveryAttemptsRef.current;

    console.warn(
      `[RADIO] Recuperação ${attempt}/${MAX_RECOVERY_ATTEMPTS} | motivo=${reason} | faixa="${track.name}" | Audio ${
        oldActiveIndex === 0 ? 'A' : 'B'
      } -> Audio ${
        newActiveIndex === 0 ? 'A' : 'B'
      }`
    );

    if (attempt > MAX_RECOVERY_ATTEMPTS) {
      console.error(
        `[RADIO] Faixa "${track.name}" falhou após ${MAX_RECOVERY_ATTEMPTS} tentativas.`
      );

      recoveringRef.current = false;
      recoveryAttemptsRef.current = 0;

      goNextHard(
        'recovery_max_attempts'
      );

      return;
    }

    const resumeTime =
      Number.isFinite(oldAudio.currentTime) &&
      oldAudio.currentTime > 0
        ? oldAudio.currentTime
        : 0;

    try {
      // --------------------------------------------------------
      // 1. Abandona o player que travou.
      // --------------------------------------------------------

      internalPauseRef.current = true;

      try {
        oldAudio.pause();
      } catch {}

      // volume zero no player velho
      if (oldActiveIndex === 0) {
        setRawVolumes(0, 0);
      } else {
        setRawVolumes(0, 0);
      }

      // --------------------------------------------------------
      // 2. Limpa completamente o OUTRO elemento.
      // --------------------------------------------------------

      try {
        newAudio.pause();
      } catch {}

      newAudio.removeAttribute('src');
      newAudio.load();

      // --------------------------------------------------------
      // 3. Coloca a mesma faixa no player novo.
      // --------------------------------------------------------

      const freshUrl =
        buildAudioUrl(track.url);

      newAudio.src = freshUrl;
      newAudio.preload = 'auto';
      newAudio.load();

      /*
        IMPORTANTE:

        Mudamos qual player é considerado ativo ANTES
        de esperar o novo áudio.

        Assim, eventos de ERROR/STALLED passam a
        representar corretamente o novo player.
      */

      activeAudioRef.current =
        newActiveIndex;

      normalizeVolumes();

      console.info(
        `[RADIO] Nova conexão de áudio iniciada no Audio ${
          newActiveIndex === 0 ? 'A' : 'B'
        }`
      );

      await waitForAudioReady(newAudio);

      // --------------------------------------------------------
      // 4. Tenta voltar aproximadamente onde estava.
      // --------------------------------------------------------

      if (
        resumeTime > 0 &&
        Number.isFinite(newAudio.duration) &&
        newAudio.duration > 0 &&
        resumeTime <
          newAudio.duration - 2
      ) {
        try {
          newAudio.currentTime =
            resumeTime;
        } catch {}
      }

      // --------------------------------------------------------
      // 5. Toca no novo elemento.
      // --------------------------------------------------------

      try {
        await newAudio.play();
      } catch (err) {
        if (isNotAllowedError(err)) {
          recoveringRef.current = false;

          handleNotAllowedError();

          return;
        }

        throw err;
      }

      // --------------------------------------------------------
      // 6. Sucesso.
      // --------------------------------------------------------

      internalPauseRef.current = false;

      try {
        oldAudio.removeAttribute('src');
        oldAudio.load();
      } catch {}

      normalizeVolumes();

      recoveryAttemptsRef.current = 0;
      recoveringRef.current = false;

      lastKnownTimeRef.current =
        newAudio.currentTime || 0;

      lastProgressAtRef.current =
        Date.now();

      console.info(
        `[RADIO] ✅ RECUPERADO | faixa="${track.name}" | Audio ${
          newActiveIndex === 0 ? 'A' : 'B'
        }`
      );
    } catch (err) {
      internalPauseRef.current = false;

      console.error(
        `[RADIO] ❌ Recovery ${attempt} falhou | faixa="${track.name}"`,
        err
      );

      recoveringRef.current = false;

      if (!isPlayingRef.current) {
        return;
      }

      /*
        Não espera muito.

        Após 1,5 segundo tenta novamente.
        Como activeAudioRef já foi trocado,
        a próxima tentativa usará o OUTRO player.
      */

      recoveryTimerRef.current =
        window.setTimeout(() => {
          recoveryTimerRef.current = null;

          recoverPlayback(
            `retry_${attempt + 1}`
          );
        }, 1500);
    }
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
        let activePlaylist =
          urlPlaylist || '';

        if (!activePlaylist) {
          const { data: config } =
            await supabase
              .from('store_config')
              .select(
                'current_playlist'
              )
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

        activeAudioRef.current = 0;

        crossfadeTriggeredRef.current =
          false;

        recoveryAttemptsRef.current = 0;
        recoveringRef.current = false;

        clearFadeTimer();
        clearRecoveryTimer();

        const saved =
          readSavedState();

        const sig =
          makePlaylistSig(list);

        if (
          saved &&
          saved.playlist ===
            activePlaylist &&
          saved.sig === sig &&
          typeof saved.index ===
            'number' &&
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
          restoreTimeRef.current =
            null;

          currentIndexRef.current = 0;

          setCurrentIndex(0);
        }

        setTimeout(() => {
          restoringRef.current =
            false;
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
          restoringRef.current =
            false;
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

  const currentTrack =
    tracks[currentIndex];

  // ============================================================
  // 2) CARREGA FAIXA ATUAL
  // ============================================================

  useEffect(() => {
    if (!currentTrack?.url) return;

    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    currentIndexRef.current =
      currentIndex;

    recoveryAttemptsRef.current = 0;
    recoveringRef.current = false;

    clearRecoveryTimer();

    /*
      Se foi crossfade, a faixa já está tocando
      no elemento correto.
    */

    if (
      skipLoadOnIndexChangeRef.current
    ) {
      skipLoadOnIndexChangeRef.current =
        false;

      clearFadeTimer();

      crossfadeTriggeredRef.current =
        false;

      normalizeVolumes();

      const active =
        getActiveAudioEl();

      lastKnownTimeRef.current =
        active?.currentTime || 0;

      lastProgressAtRef.current =
        Date.now();

      forceSaveNow();

      return;
    }

    clearFadeTimer();

    crossfadeTriggeredRef.current =
      false;

    const activeEl =
      getActiveAudioEl();

    const inactiveEl =
      getInactiveAudioEl();

    if (
      !activeEl ||
      !inactiveEl
    ) {
      return;
    }

    // limpa player inativo
    resetAudioElement(
      inactiveEl
    );

    internalPauseRef.current = true;

    try {
      activeEl.pause();
    } catch {}

    activeEl.removeAttribute(
      'src'
    );

    activeEl.load();

    activeEl.src =
      buildAudioUrl(
        currentTrack.url
      );

    activeEl.preload = 'auto';

    activeEl.load();

    normalizeVolumes();

    lastKnownTimeRef.current = 0;

    lastProgressAtRef.current =
      Date.now();

    const onLoaded = () => {
      if (
        restoreTimeRef.current !==
        null
      ) {
        try {
          activeEl.currentTime =
            Math.max(
              0,
              restoreTimeRef.current
            );
        } catch {}

        restoreTimeRef.current =
          null;
      }

      activeEl.removeEventListener(
        'loadedmetadata',
        onLoaded
      );
    };

    activeEl.addEventListener(
      'loadedmetadata',
      onLoaded
    );

    window.setTimeout(() => {
      internalPauseRef.current =
        false;
    }, 0);

    if (isPlayingRef.current) {
      activeEl
        .play()
        .then(() => {
          setNeedsUserPlay(false);

          console.info(
            `[RADIO] ▶ Tocando: ${currentTrack.name}`
          );
        })
        .catch((err) => {
          handlePlayError(
            err,
            'initial_play'
          );
        });
    }

    return () => {
      activeEl.removeEventListener(
        'loadedmetadata',
        onLoaded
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
    isPlayingRef.current =
      isPlaying;

    const activeEl =
      getActiveAudioEl();

    if (!activeEl) return;

    if (isPlaying) {
      activeEl
        .play()
        .then(() => {
          setNeedsUserPlay(false);

          lastProgressAtRef.current =
            Date.now();
        })
        .catch((err) => {
          handlePlayError(
            err,
            'state_play'
          );
        });

      requestWakeLock();
    } else {
      if (
        !needsUserPlay
      ) {
        internalPauseRef.current =
          true;

        audioARef.current?.pause();
        audioBRef.current?.pause();

        window.setTimeout(() => {
          internalPauseRef.current =
            false;
        }, 0);
      }

      releaseWakeLock();
    }

    forceSaveNow();

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // ============================================================
  // 4) VOLUME
  // ============================================================

  useEffect(() => {
    volumeRef.current = volume;

    if (
      fadeTimerRef.current !== null
    ) {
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

    const interval =
      window.setInterval(() => {
        if (
          restoringRef.current
        ) {
          return;
        }

        const now =
          Date.now();

        if (
          now -
            lastSaveAtRef.current <
          8000
        ) {
          return;
        }

        lastSaveAtRef.current =
          now;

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
  // 6) CROSSFADE
  // ============================================================

  function maybeCrossfade() {
    const list =
      tracksRef.current;

    if (!list.length) return;

    if (
      crossfadeTriggeredRef.current
    ) {
      return;
    }

    if (
      !isPlayingRef.current
    ) {
      return;
    }

    if (
      recoveringRef.current
    ) {
      return;
    }

    const activeIndex =
      activeAudioRef.current;

    const inactiveIndex: 0 | 1 =
      activeIndex === 0 ? 1 : 0;

    const activeEl =
      getAudioByIndex(
        activeIndex
      );

    const inactiveEl =
      getAudioByIndex(
        inactiveIndex
      );

    if (
      !activeEl ||
      !inactiveEl
    ) {
      return;
    }

    const duration =
      activeEl.duration;

    const current =
      activeEl.currentTime;

    if (
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      return;
    }

    const timeLeft =
      duration - current;

    if (
      timeLeft >
      CROSSFADE_SECONDS
    ) {
      return;
    }

    crossfadeTriggeredRef.current =
      true;

    clearFadeTimer();

    const nextIndex =
      (currentIndexRef.current +
        1) %
      list.length;

    const nextTrack =
      list[nextIndex];

    if (!nextTrack?.url) {
      crossfadeTriggeredRef.current =
        false;

      return;
    }

    try {
      inactiveEl.pause();

      inactiveEl.removeAttribute(
        'src'
      );

      inactiveEl.load();

      inactiveEl.src =
        buildAudioUrl(
          nextTrack.url
        );

      inactiveEl.preload =
        'auto';

      inactiveEl.load();
    } catch {
      crossfadeTriggeredRef.current =
        false;

      return;
    }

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
            (CROSSFADE_SECONDS *
              1000) /
              FADE_STEP_MS
          )
        );

        let step = 0;

        fadeTimerRef.current =
          window.setInterval(
            () => {
              step++;

              const t =
                step / steps;

              const outVol =
                1 - t;

              const inVol = t;

              if (
                activeIndex === 0
              ) {
                setRawVolumes(
                  outVol,
                  inVol
                );
              } else {
                setRawVolumes(
                  inVol,
                  outVol
                );
              }

              if (
                step >= steps
              ) {
                clearFadeTimer();

                /*
                  Faz o NOVO player virar
                  oficialmente o ativo.
                */

                activeAudioRef.current =
                  inactiveIndex;

                internalPauseRef.current =
                  true;

                try {
                  activeEl.pause();
                  activeEl.removeAttribute(
                    'src'
                  );
                  activeEl.load();
                } catch {}

                window.setTimeout(
                  () => {
                    internalPauseRef.current =
                      false;
                  },
                  0
                );

                currentIndexRef.current =
                  nextIndex;

                skipLoadOnIndexChangeRef.current =
                  true;

                recoveryAttemptsRef.current =
                  0;

                recoveringRef.current =
                  false;

                lastKnownTimeRef.current =
                  inactiveEl.currentTime ||
                  0;

                lastProgressAtRef.current =
                  Date.now();

                setCurrentIndex(
                  nextIndex
                );

                crossfadeTriggeredRef.current =
                  false;

                console.info(
                  `[RADIO] Crossfade concluído -> ${nextTrack.name}`
                );
              }
            },
            FADE_STEP_MS
          );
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
          NÃO troca currentIndex aqui.

          A faixa atual continua até acabar.

          Quando ended disparar, fazemos
          troca normal.

          Se o áudio atual travar também,
          watchdog/recovery assume.
        */
      });
  }

  // ============================================================
  // TIMEUPDATE
  // ============================================================

  function handleTimeUpdate(
    e: React.SyntheticEvent<HTMLAudioElement>
  ) {
    const activeEl =
      getActiveAudioEl();

    if (
      e.currentTarget !==
      activeEl
    ) {
      return;
    }

    maybeCrossfade();

    const t =
      activeEl.currentTime || 0;

    const now =
      Date.now();

    if (
      t >
      lastKnownTimeRef.current +
        0.2
    ) {
      lastKnownTimeRef.current =
        t;

      lastProgressAtRef.current =
        now;
    }

    if (
      now -
        lastSaveAtRef.current >=
      8000
    ) {
      lastSaveAtRef.current =
        now;

      if (
        !restoringRef.current
      ) {
        forceSaveNow();
      }
    }
  }

  // ============================================================
  // 7) WATCHDOG
  // ============================================================

  useEffect(() => {
    const timer =
      window.setInterval(() => {
        if (
          !isPlayingRef.current
        ) {
          return;
        }

        if (
          recoveringRef.current
        ) {
          return;
        }

        if (
          !tracksRef.current.length
        ) {
          return;
        }

        const activeEl =
          getActiveAudioEl();

        if (!activeEl) return;

        const now =
          Date.now();

        const stuckMs =
          now -
          lastProgressAtRef.current;

        /*
          Se o player diz que deveria tocar,
          mas está pausado:
        */

        if (
          activeEl.paused &&
          !activeEl.ended &&
          !internalPauseRef.current
        ) {
          console.warn(
            '[RADIO] Watchdog detectou player pausado inesperadamente.'
          );

          recoverPlayback(
            'watchdog_paused'
          );

          return;
        }

        /*
          currentTime não avançou:
        */

        if (
          stuckMs >
          STUCK_AFTER_MS
        ) {
          console.warn(
            `[RADIO] Watchdog: áudio sem progresso há ${Math.round(
              stuckMs / 1000
            )}s`
          );

          recoverPlayback(
            'watchdog_stuck'
          );
        }
      },
      WATCHDOG_INTERVAL_MS
    );

    return () => {
      window.clearInterval(timer);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 8) EVENTOS DOS DOIS <audio>
  // ============================================================

  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;

    if (!a || !b) return;

    const onEnded = (
      e: Event
    ) => {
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
        `[RADIO] Faixa terminou: ${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }`
      );

      goNextHard(
        'ended'
      );
    };

    const onError = (
      e: Event
    ) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      if (
        recoveringRef.current
      ) {
        return;
      }

      const mediaError =
        activeEl?.error;

      console.error(
        `[RADIO] AUDIO ERROR | code=${
          mediaError?.code ??
          'unknown'
        } | faixa="${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }"`
      );

      recoverPlayback(
        `audio_error_${
          mediaError?.code ??
          'unknown'
        }`
      );
    };

    const onStalled = (
      e: Event
    ) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      if (
        recoveringRef.current
      ) {
        return;
      }

      console.warn(
        `[RADIO] STALLED | faixa="${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }"`
      );

      recoverPlayback(
        'stalled'
      );
    };

    const onWaiting = (
      e: Event
    ) => {
      const activeEl =
        getActiveAudioEl();

      if (
        e.target !== activeEl
      ) {
        return;
      }

      console.warn(
        `[RADIO] WAITING | faixa="${
          tracksRef.current[
            currentIndexRef.current
          ]?.name ??
          'desconhecida'
        }"`
      );

      /*
        WAITING sozinho não inicia recovery.

        Streaming pode gerar WAITING
        por alguns milissegundos normalmente.

        Se realmente travar,
        watchdog pega em 12 segundos.
      */
    };

    const onPlaying = (
      e: Event
    ) => {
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
  // 9) VOLTOU PARA A ABA
  // ============================================================

  useEffect(() => {
    const onVisibilityChange =
      () => {
        if (
          document.hidden
        ) {
          return;
        }

        if (
          !isPlayingRef.current
        ) {
          return;
        }

        requestWakeLock();

        const activeEl =
          getActiveAudioEl();

        if (
          activeEl?.paused
        ) {
          activeEl
            .play()
            .catch((err) => {
              handlePlayError(
                err,
                'visibility_resume'
              );
            });
        }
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

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ============================================================
  // 10) ONLINE / OFFLINE
  // ============================================================

  useEffect(() => {
    const onOffline = () => {
      console.warn(
        '[RADIO] 🌐 Navegador detectou internet OFFLINE.'
      );
    };

    const onOnline = () => {
      console.info(
        '[RADIO] 🌐 Internet voltou.'
      );

      /*
        Não tenta se usuário pausou.
      */

      if (
        !isPlayingRef.current
      ) {
        return;
      }

      lastProgressAtRef.current =
        Date.now();

      recoverPlayback(
        'internet_online'
      );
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
  // CONTROLES
  // ============================================================

  function handlePlayPause() {
    /*
      Usuário clicou.

      Agora temos um gesto válido para
      liberar autoplay do Chrome.
    */

    if (
      !isPlayingRef.current
    ) {
      setNeedsUserPlay(false);

      recoveryAttemptsRef.current =
        0;

      recoveringRef.current =
        false;

      clearRecoveryTimer();

      lastProgressAtRef.current =
        Date.now();

      isPlayingRef.current =
        true;

      setIsPlaying(true);

      requestWakeLock();

      const activeEl =
        getActiveAudioEl();

      if (activeEl) {
        activeEl
          .play()
          .then(() => {
            console.info(
              '[RADIO] Reprodução iniciada pelo usuário.'
            );
          })
          .catch((err) => {
            handlePlayError(
              err,
              'user_play'
            );
          });
      }

      return;
    }

    /*
      Usuário clicou PAUSAR.
    */

    isPlayingRef.current =
      false;

    setIsPlaying(false);

    setNeedsUserPlay(false);

    clearRecoveryTimer();

    recoveringRef.current =
      false;
  }

  function handleNext() {
    if (
      !tracksRef.current.length
    ) {
      return;
    }

    forceSaveNow();

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current =
      false;

    recoveringRef.current =
      false;

    recoveryAttemptsRef.current =
      0;

    isPlayingRef.current = true;

    setIsPlaying(true);

    const nextIndex =
      (currentIndexRef.current +
        1) %
      tracksRef.current.length;

    currentIndexRef.current =
      nextIndex;

    setCurrentIndex(
      nextIndex
    );
  }

  function handlePrev() {
    const list =
      tracksRef.current;

    if (!list.length) {
      return;
    }

    forceSaveNow();

    clearFadeTimer();
    clearRecoveryTimer();

    crossfadeTriggeredRef.current =
      false;

    recoveringRef.current =
      false;

    recoveryAttemptsRef.current =
      0;

    isPlayingRef.current =
      true;

    setIsPlaying(true);

    const prevIndex =
      currentIndexRef.current -
        1 <
      0
        ? list.length - 1
        : currentIndexRef.current -
          1;

    currentIndexRef.current =
      prevIndex;

    setCurrentIndex(
      prevIndex
    );
  }

  function handleVolumeChange(
    e: ChangeEvent<HTMLInputElement>
  ) {
    const nextVolume =
      Number(e.target.value);

    volumeRef.current =
      nextVolume;

    setVolume(
      nextVolume
    );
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

          <div className="radio-controls">
            <button
              type="button"
              className="radio-btn ghost"
              onClick={
                handlePrev
              }
            >
              ‹‹
            </button>

            <button
              type="button"
              className="radio-btn primary"
              onClick={
                handlePlayPause
              }
            >
              {isPlaying
                ? 'Pausar'
                : 'Tocar'}
            </button>

            <button
              type="button"
              className="radio-btn ghost"
              onClick={
                handleNext
              }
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