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
const SPECIAL_REFRESH_MS = 60000;
const CONFIG_COLUMNS = 'current_playlist,special_enabled,special_playlist,special_interval,special_start,special_end,playback_mode';
const AD_INTERVAL = 12;
type PlaybackMode = 'sequential' | 'smart';

type Track = {
  id: string;
  name: string;
  url: string;
  type: string;
  active: boolean;
  playlist: string;
  sort_order?: number | null;
  genre?: string | null;
};

type SpecialConfig = {
  playback_mode?: PlaybackMode;
  special_enabled: boolean;
  special_playlist: string | null;
  special_interval: number;
  special_start: string | null;
  special_end: string | null;
};

function isSpecialActive(config: SpecialConfig | null, main: string, now = Date.now()) {
  if (!config?.special_enabled || !config.special_playlist || config.special_playlist === main) return false;
  if (!Number.isInteger(config.special_interval) || config.special_interval < 1) return false;
  const start = config.special_start ? Date.parse(config.special_start) : -Infinity;
  const end = config.special_end ? Date.parse(config.special_end) : Infinity;
  return now >= start && now < end;
}

function specialKey(config: SpecialConfig | null) {
  return config ? JSON.stringify([config.special_playlist, config.special_start, config.special_end]) : '';
}

// Sorteia sem reposição. Evita repetir a última faixa na virada do ciclo.
function pickSpecial(list: Track[], used: string[], last: string | null, random = Math.random) {
  let cycle = used.filter(id => list.some(track => track.id === id));
  let available = list.filter(track => !cycle.includes(track.id));
  if (!available.length) {
    cycle = [];
    available = list.length > 1 ? list.filter(track => track.id !== last) : list;
  }
  if (!available.length) return null;
  const track = available[Math.floor(random() * available.length)];
  return { track, used: [...cycle, track.id] };
}

function genreOf(track?: Track | null) {
  if (!track) return '';
  const genre = track.genre?.trim().toLowerCase();
  if (genre) return genre;
  const name = track.name.trim().toLowerCase();
  if (['anuncio', 'anuncio1', 'anuncio2', 'anuncios'].includes(name)) return 'anuncios';
  if (['mpb', 'bossa', 'brasil'].includes(name)) return 'brasil';
  return ['chill', 'jazz', 'pop', 'balanga', 'blues', 'rnb', 'rock', 'natal'].includes(name) ? name : 'outros';
}

function isAd(track?: Track | null) {
  return !!track && (genreOf(track) === 'anuncios' || ['ad', 'ads', 'advertisement', 'anuncio', 'commercial'].includes(track.type.toLowerCase()));
}

function isRegular(track?: Track | null) {
  return !!track && track.type === 'music' && !isAd(track) && genreOf(track) !== 'natal';
}

// Sorteio proporcional ao estoque restante de faixas, sem reposição.
// Evita o mesmo gênero em sequência quando ainda há alternativa.
function pickSmart(list: Track[], used: string[], last: Track | null, random = Math.random) {
  const pool = list.filter(isRegular);
  const ids = new Set(pool.map(track => track.id));
  let cycle = [...new Set(used.filter(id => ids.has(id)))];
  let seen = new Set(cycle);
  let available = pool.filter(track => !seen.has(track.id));
  if (!available.length) {
    cycle = [];
    available = pool.length > 1 ? pool.filter(track => track.id !== last?.id) : pool;
  }
  if (!available.length) return null;
  const different = available.filter(track => genreOf(track) !== genreOf(last));
  if (different.length) available = different;
  const track = available[Math.floor(random() * available.length)];
  return { track, used: [...cycle, track.id] };
}

function savedIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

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

function readSavedState(key = STORAGE_KEY): any | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSavedState(state: any, key = STORAGE_KEY) {
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch {}
}

export default function PlayerClient() {
  const searchParams = useSearchParams();
  const urlPlaylist = searchParams.get('pl');
  const modeOverride = searchParams.get('mode');
  const storageKey = modeOverride === 'smart' || modeOverride === 'sequential' ? `${STORAGE_KEY}_test_${modeOverride}` : STORAGE_KEY;

  const [playlist, setPlaylist] = useState('loja');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [specialTrack, setSpecialTrack] = useState<Track | null>(null);
  const [playbackRevision, setPlaybackRevision] = useState(0);
  const [playbackMode, setPlaybackMode] = useState<PlaybackMode>('sequential');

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
  const playlistRef = useRef('loja');
  const specialConfigRef = useRef<SpecialConfig | null>(null);
  const specialTracksRef = useRef<Track[]>([]);
  const specialTrackRef = useRef<Track | null>(null);
  const normalCountRef = useRef(0);
  const specialUsedRef = useRef<string[]>([]);
  const lastSpecialRef = useRef<string | null>(null);
  const playbackModeRef = useRef<PlaybackMode>('sequential');
  const desiredModeRef = useRef<PlaybackMode>('sequential');
  const pendingLibraryRef = useRef<Track[] | null>(null);
  const smartUsedRef = useRef<string[]>([]);
  const smartHistoryRef = useRef<string[]>([]);
  const adCountRef = useRef(0);
  const adUsedRef = useRef<string[]>([]);
  const lastAdRef = useRef<string | null>(null);

  function resolveMode(config: SpecialConfig | null, main: string): PlaybackMode {
    // A playlist natal continua disponível para reprodução isolada.
    if (main === 'natal' || main === config?.special_playlist) return 'sequential';
    if (modeOverride === 'smart' || modeOverride === 'sequential') return modeOverride;
    return config?.playback_mode === 'smart' ? 'smart' : 'sequential';
  }

  function rememberSmart(track?: Track | null) {
    if (!isRegular(track) || !track) return;
    if (!smartUsedRef.current.includes(track.id)) smartUsedRef.current.push(track.id);
    if (smartHistoryRef.current[smartHistoryRef.current.length - 1] !== track.id) {
      smartHistoryRef.current = [...smartHistoryRef.current, track.id].slice(-1000);
    }
  }

  function selectSpecial(track: Track | null) {
    specialTrackRef.current = track;
    setSpecialTrack(track);
  }

  function applySpecialConfig(config: SpecialConfig | null, specialList: Track[]) {
    const oldConfig = specialConfigRef.current;
    const sameCampaign = specialKey(oldConfig) === specialKey(config);
    if (!sameCampaign) {
      specialUsedRef.current = [];
      lastSpecialRef.current = null;
    }
    if (!sameCampaign || !isSpecialActive(config, playlistRef.current) ||
        !isSpecialActive(oldConfig, playlistRef.current)) {
      normalCountRef.current = 0;
    }
    specialConfigRef.current = config;
    specialTracksRef.current = specialList;
  }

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
      playlist: playlistRef.current,
      sig: makePlaylistSig(tracksRef.current),
      index: currentIndexRef.current,
      normalTrackId: tracksRef.current[currentIndexRef.current]?.id,
      specialTrackId: specialTrackRef.current?.id ?? null,
      specialKey: specialKey(specialConfigRef.current),
      normalCount: normalCountRef.current,
      specialUsed: specialUsedRef.current,
      lastSpecialId: lastSpecialRef.current,
      playbackMode: playbackModeRef.current,
      smartUsed: smartUsedRef.current,
      smartHistory: smartHistoryRef.current,
      adCount: adCountRef.current,
      adUsed: adUsedRef.current,
      lastAdId: lastAdRef.current,
      insertKind: specialTrackRef.current ? (isAd(specialTrackRef.current) ? 'ad' : 'special') : null,
      time: audio?.currentTime || 0,
      volume: volumeRef.current,
      isPlaying: isPlayingRef.current,
      updatedAt: Date.now(),
    }, storageKey);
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
    const oldSpecial = specialTrackRef.current;
    const oldNormal = list[oldIndex];
    const oldTrack = oldSpecial ?? oldNormal;
    const config = specialConfigRef.current;
    const active = isSpecialActive(config, playlistRef.current);
    const completed = reason === 'ended' ||
      (reason.startsWith('internet_reconnected') && audioRef.current?.ended === true);
    const refreshed = pendingLibraryRef.current;
    // Adota o catálogo atualizado apenas na troca de faixa, nunca durante o áudio.
    const nextList = refreshed?.length ? refreshed : list;
    const desired = desiredModeRef.current;
    const mode: PlaybackMode = desired === 'smart' && nextList.some(isRegular) ? 'smart' : 'sequential';
    const oldMode = playbackModeRef.current;
    if (mode !== oldMode) {
      playbackModeRef.current = mode;
      setPlaybackMode(mode);
      if (mode === 'smart') {
        smartUsedRef.current = [];
        smartHistoryRef.current = [];
        adCountRef.current = 0;
        adUsedRef.current = [];
        lastAdRef.current = null;
        rememberSmart(oldNormal);
      }
    }
    let nextIndex = (oldIndex + 1) % list.length;
    let nextSpecial: Track | null = null;
    if (!active) normalCountRef.current = 0;
    if (!oldSpecial && completed && isRegular(oldTrack)) {
      if (active) normalCountRef.current += 1;
      if (mode === 'smart') adCountRef.current += 1;
    }

    // Prioriza Natal quando ambos estiverem pendentes; não encadeia inserções.
    if (!oldSpecial && active && config && normalCountRef.current >= config.special_interval) {
      const pick = pickSpecial(specialTracksRef.current, specialUsedRef.current, lastSpecialRef.current);
      if (pick) {
        nextSpecial = pick.track;
        specialUsedRef.current = pick.used;
        lastSpecialRef.current = pick.track.id;
        normalCountRef.current = 0;
      }
    }
    if (!oldSpecial && !nextSpecial && mode === 'smart' && adCountRef.current >= AD_INTERVAL) {
      const pick = pickSpecial(nextList.filter(isAd), adUsedRef.current, lastAdRef.current);
      if (pick) {
        nextSpecial = pick.track;
        adUsedRef.current = pick.used;
        lastAdRef.current = pick.track.id;
        adCountRef.current = 0;
      }
    }
    let playbackList = list;
    if (nextSpecial) {
      // Mantém a âncora normal até a inserção terminar.
      nextIndex = oldIndex;
    } else {
      playbackList = nextList;
      pendingLibraryRef.current = null;
      if (mode === 'smart') {
        const pick = pickSmart(playbackList, smartUsedRef.current, oldNormal ?? null);
        if (pick) {
          smartUsedRef.current = pick.used;
          rememberSmart(pick.track);
          nextIndex = playbackList.findIndex(track => track.id === pick.track.id);
        }
      } else {
        const anchor = playbackList.findIndex(track => track.id === oldNormal?.id);
        if (anchor >= 0) nextIndex = (anchor + 1) % playbackList.length;
        else {
          // Se a faixa corrente foi removida, busca a próxima sobrevivente da ordem antiga.
          const surviving = Array.from({ length: list.length }, (_, i) => list[(oldIndex + i + 1) % list.length])
            .map(track => playbackList.findIndex(item => item.id === track.id)).find(index => index >= 0);
          nextIndex = surviving ?? 0;
        }
      }
    }

    console.warn(
      `[RADIO] ⏭ PRÓXIMA | ${reason} | ` +
        `"${oldTrack?.name ?? '?'}" -> ` +
        `"${(nextSpecial ?? playbackList[nextIndex])?.name ?? '?'}"`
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

    if (playbackList !== list) {
      tracksRef.current = playbackList;
      setTracks(playbackList);
    }
    currentIndexRef.current = nextIndex;
    selectSpecial(nextSpecial);
    setCurrentIndex(nextIndex);
    setPlaybackRevision(value => value + 1);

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
    if (!onlineRef.current || advancingRef.current) return;

    let previousIndex = specialTrackRef.current
      ? currentIndexRef.current
      : (currentIndexRef.current - 1 + list.length) % list.length;
    if (playbackModeRef.current === 'smart') {
      previousIndex = currentIndexRef.current;
      if (!specialTrackRef.current) {
        while (smartHistoryRef.current.length > 1) {
          smartHistoryRef.current.pop();
          const id = smartHistoryRef.current[smartHistoryRef.current.length - 1];
          const index = list.findIndex(track => track.id === id && isRegular(track));
          if (index >= 0) { previousIndex = index; break; }
        }
      }
    }
    normalCountRef.current = 0;
    pendingNextOnReconnectRef.current = false;
    setWaitingForNetwork(false);

    destroyCurrentAudio();

    lastKnownTimeRef.current = 0;
    lastProgressAtRef.current = Date.now();

    currentIndexRef.current = previousIndex;
    selectSpecial(null);
    setCurrentIndex(previousIndex);
    setPlaybackRevision(value => value + 1);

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
        (specialTrackRef.current ?? tracksRef.current[currentIndexRef.current])?.name ??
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

    const failedGeneration = audioGenerationRef.current;
    window.setTimeout(() => {
      if (failedGeneration === audioGenerationRef.current) goNext(reason);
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
    let cancelled = false;
    let refreshing = false;
    let ready = false;

    async function fetchConfig() {
      const { data, error } = await supabase
        .from('store_config')
        .select(CONFIG_COLUMNS)
        .eq('id', 1)
        .single();
      if (error) throw error;
      return data;
    }

    async function fetchSpecial(config: SpecialConfig | null, main: string): Promise<Track[]> {
      if (!isSpecialActive(config, main) || !config?.special_playlist) return [];
      const { data, error } = await supabase
        .from('tracks')
        .select('*')
        .eq('active', true)
        .eq('playlist', config.special_playlist)
        .eq('type', 'music')
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true });
      if (error) throw error;
      return ((data || []) as Track[]).filter(track => !!track.url);
    }

    async function fetchMain(main: string): Promise<Track[]> {
      // Paginação evita o limite padrão de 1000 registros da API.
      const result: Track[] = [];
      const pageSize = 500;
      for (let start = 0; ; start += pageSize) {
        const { data, error } = await supabase.from('tracks').select('*')
          .eq('active', true).eq('playlist', main)
          .order('sort_order', { ascending: true, nullsFirst: false })
          .order('created_at', { ascending: true }).order('id', { ascending: true })
          .range(start, start + pageSize - 1);
        if (error) throw error;
        const page = (data || []) as Track[];
        result.push(...page.filter(track => !!track.url));
        if (page.length < pageSize) return result;
      }
    }

    async function refreshSpecial() {
      if (cancelled || !ready || refreshing || !navigator.onLine) return;
      refreshing = true;
      try {
        const config = await fetchConfig();
        if (cancelled) return;
        let specialList: Track[] = [];
        try {
          specialList = await fetchSpecial(config, playlistRef.current);
        } catch (err) {
          // Não interrompe a música atual se a consulta complementar falhar.
          console.warn('[RADIO] Falha carregando especiais', err);
          if (specialKey(config) === specialKey(specialConfigRef.current)) {
            specialList = specialTracksRef.current;
          }
        }
        if (!cancelled) {
          applySpecialConfig(config, specialList);
          desiredModeRef.current = resolveMode(config, playlistRef.current);
        }
        try {
          const fresh = await fetchMain(playlistRef.current);
          if (!cancelled && fresh.length) {
            pendingLibraryRef.current = JSON.stringify(fresh) === JSON.stringify(tracksRef.current) ? null : fresh;
          }
        } catch (err) {
          console.warn('[RADIO] Biblioteca indisponível; mantendo catálogo anterior', err);
        }
      } catch (err) {
        console.warn('[RADIO] Falha atualizando programação especial', err);
      } finally {
        refreshing = false;
      }
    }

    async function load() {
      setLoading(true);
      setError(null);
      restoringRef.current = true;
      normalCountRef.current = 0;
      specialConfigRef.current = null;
      specialTracksRef.current = [];
      specialUsedRef.current = [];
      lastSpecialRef.current = null;
      pendingLibraryRef.current = null;
      smartUsedRef.current = [];
      smartHistoryRef.current = [];
      adCountRef.current = 0;
      adUsedRef.current = [];
      lastAdRef.current = null;
      selectSpecial(null);

      try {
        onlineRef.current = navigator.onLine;
        let config: (SpecialConfig & { current_playlist: string | null }) | null = null;
        try {
          config = await fetchConfig();
        } catch (err) {
          console.warn('[RADIO] Configuração especial indisponível', err);
        }
        if (cancelled) return;

        let activePlaylist = urlPlaylist || config?.current_playlist || '';
        if (!activePlaylist) {
          const { data: mainConfig, error: mainError } = await supabase
            .from('store_config').select('current_playlist').eq('id', 1).single();
          if (mainError) console.warn('[RADIO] Configuração principal indisponível', mainError);
          activePlaylist = mainConfig?.current_playlist ?? 'loja';
        }
        if (cancelled) return;
        playlistRef.current = activePlaylist;
        setPlaylist(activePlaylist);

        const list = await fetchMain(activePlaylist);
        if (cancelled) return;
        const desired = resolveMode(config, activePlaylist);
        const mode = desired === 'smart' && list.some(isRegular) ? 'smart' : 'sequential';
        desiredModeRef.current = desired;
        playbackModeRef.current = mode;
        setPlaybackMode(mode);
        let specialList: Track[] = [];
        try {
          specialList = await fetchSpecial(config, activePlaylist);
        } catch (err) {
          console.warn('[RADIO] Iniciando sem programação especial', err);
        }
        if (cancelled) return;
        applySpecialConfig(config, specialList);

        const saved = readSavedState(storageKey);
        const sig = makePlaylistSig(list);
        let index = 0;
        let resumeSpecial: Track | null = null;
        let resumed = false;
        restoreTimeRef.current = null;

        if (saved && saved.playlist === activePlaylist) {
          if (typeof saved.volume === 'number' && Number.isFinite(saved.volume)) {
            volumeRef.current = Math.min(1, Math.max(0, saved.volume));
            setVolume(volumeRef.current);
          }
          if (typeof saved.isPlaying === 'boolean') {
            isPlayingRef.current = saved.isPlaying;
            setIsPlaying(saved.isPlaying);
          }
          const sameListIndex = saved.sig === sig && Number.isInteger(saved.index) &&
            saved.index >= 0 && saved.index < list.length ? saved.index : -1;
          const idIndex = list.findIndex(track => track.id === saved.normalTrackId);
          const resumeIndex = idIndex >= 0 ? idIndex : sameListIndex;

          if (isSpecialActive(config, activePlaylist) && saved.specialKey === specialKey(config)) {
            specialUsedRef.current = Array.isArray(saved.specialUsed)
              ? saved.specialUsed.filter((id: unknown) => typeof id === 'string') : [];
            lastSpecialRef.current = typeof saved.lastSpecialId === 'string' ? saved.lastSpecialId : null;
            normalCountRef.current = Number.isInteger(saved.normalCount) && saved.normalCount >= 0
              ? saved.normalCount : 0;
            if (resumeIndex >= 0) {
              resumeSpecial = specialList.find(track => track.id === saved.specialTrackId) ?? null;
            }
          }
          if (mode === 'smart' && saved.playbackMode === 'smart') {
            smartUsedRef.current = savedIds(saved.smartUsed);
            smartHistoryRef.current = savedIds(saved.smartHistory).slice(-1000);
            adCountRef.current = Number.isInteger(saved.adCount) && saved.adCount >= 0 ? saved.adCount : 0;
            adUsedRef.current = savedIds(saved.adUsed);
            lastAdRef.current = typeof saved.lastAdId === 'string' ? saved.lastAdId : null;
            if (resumeIndex >= 0 && saved.insertKind === 'ad') {
              resumeSpecial = list.find(track => track.id === saved.specialTrackId && isAd(track)) ?? null;
            }
          }
          if (resumeIndex >= 0 && (mode !== 'smart' || isRegular(list[resumeIndex]))) {
            index = resumeIndex;
            resumed = true;
            if (saved.specialTrackId && !resumeSpecial) {
              // Se a campanha encerrou, volta à próxima música principal.
              if (mode === 'smart') {
                rememberSmart(list[index]);
                const pick = pickSmart(list, smartUsedRef.current, list[index]);
                if (pick) { smartUsedRef.current = pick.used; index = list.findIndex(track => track.id === pick.track.id); }
              } else index = (index + 1) % list.length;
            } else {
              restoreTimeRef.current = typeof saved.time === 'number' && Number.isFinite(saved.time)
                ? saved.time : 0;
            }
          }
        }

        if (mode === 'smart') {
          if (!resumed) {
            const pick = pickSmart(list, smartUsedRef.current, null);
            if (pick) { smartUsedRef.current = pick.used; index = list.findIndex(track => track.id === pick.track.id); }
            restoreTimeRef.current = null;
            resumeSpecial = null;
          }
          rememberSmart(list[index]);
        }
        tracksRef.current = list;
        currentIndexRef.current = index;
        setTracks(list);
        setCurrentIndex(index);
        selectSpecial(resumeSpecial);
        ready = true;
        restoringRef.current = false;
      } catch (err) {
        if (cancelled) return;
        console.error('[RADIO] Erro carregando playlist', err);
        setError('Não foi possível carregar as músicas.');
        tracksRef.current = [];
        setTracks([]);
        restoringRef.current = false;
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    const interval = window.setInterval(() => { void refreshSpecial(); }, SPECIAL_REFRESH_MS);
    const onOnline = () => { void refreshSpecial(); };
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener('online', onOnline);
      destroyCurrentAudio();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlPlaylist, modeOverride]);

  const currentTrack = specialTrack ?? tracks[currentIndex];

  // ============================================================
  // CRIA PLAYER NOVO A CADA MÚSICA
  // ============================================================

  useEffect(() => {
    if (loading || !currentTrack?.url) return;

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
    loading,
    currentIndex,
    currentTrack?.id,
    currentTrack?.url,
    playbackRevision,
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
    specialTrack,
    playbackRevision,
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

      const selected = specialTrackRef.current ?? tracksRef.current[currentIndexRef.current];
      if (!audio && selected) {
        audio = createFreshAudio(selected);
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
              {currentTrack?.name}
            </p>

            <p className="radio-track-meta">
              {specialTrack
                ? (isAd(specialTrack) ? 'Anúncio institucional' : `Programação especial • ${specialTrack.playlist === 'natal' ? 'Natal' : specialTrack.playlist}`)
                : playbackMode === 'smart' ? `Modo inteligente • ${genreOf(currentTrack)}` : `Faixa ${currentIndex + 1} de ${tracks.length}`}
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