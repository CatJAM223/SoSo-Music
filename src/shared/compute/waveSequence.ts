import { recordingKey } from '../types/musicDomain.ts';
import type { Track, WaveMood } from '../types/index.ts';
import type { WaveQueueOptions } from '../utils/waveQueue.ts';
import {
  readWaveArtistKeys,
  getWaveArtistNamesBatch,
  createWaveSongIdentifier,
  isWaveNonMusic,
} from '../utils/waveIdentity.ts';
import {
  isWaveMoodMismatch,
  waveVersionFlags,
  isWaveRankingNonSong,
} from '../utils/waveTrackMetadata.ts';
import { waveMusicProfile } from '../utils/waveMusicProfile.ts';
import { withWaveTextCache } from './waveTextCache.ts';
import { readSongMetadata, songMetadataMode } from './songMetadata.ts';
import { encodeSongs, encodeNumbers, numericNames } from './songPacket.ts';
import { MAX_COMPUTE_INPUT, runRustCompute, waveMoodId } from './rustCore.ts';
import { WAVE_FAMILIARITY, readWaveNovelty, type WaveFamiliarity } from '../types/wavePolicy.ts';
/** This layer encodes metadata and maps Rust indices. It contains no alternative scorer. */
export function sequenceWaveIndices(
  tracks: Track[],
  mood: WaveMood,
  familiarArtists: string[],
  limit = 25,
  options: WaveQueueOptions = {},
  familiarity?: Map<number, WaveFamiliarity>,
): number[] {
  return withWaveTextCache(() => {
    if (tracks.length > 4096) throw Error('Очередь превышает лимит 4096 кандидатов');
    // V5 keeps mode groups through reorders. Opening history and jitter apply only at launch.
    const novelty = readWaveNovelty(options.novelty);
    const opening = novelty && options.openingTracks;
    const modePacket = novelty && (opening || tracks.some((track) => track.waveModeGroup));
    const groups = [
      tracks,
      options.recentTracks || [],
      options.offeredTracks || [],
      options.tasteTracks || [],
      options.positiveTracks || [],
      options.skippedTracks || [],
      options.learnedTracks || [],
      ...(modePacket ? [opening?.slice(-40) ?? []] : []),
    ];
    if (groups.some((g) => g.length > 4096)) throw Error('Wave context exceeds compute limit');
    const all = groups.flat();
    // Send the known artist catalog once per batch, including history, instead of
    // rebuilding and transferring it for every individual candidate.
    const names = getWaveArtistNamesBatch([...tracks, ...(options.recentTracks || [])]);
    const known = [...new Set([...familiarArtists, ...names.flat()])];
    const artists = numericNames(),
      styles = numericNames(),
      ids = numericNames(),
      sources = numericNames();
    const credits = getWaveArtistNamesBatch(familiarArtists.map((artist) => ({ artist }))).flat();
    const familiar = readSongMetadata(
      songMetadataMode.artistKey,
      credits.map((artist) => ({ artist })),
    ).map(({ names }) => artists.id(names[0]));
    const feedback = [...(options.artistFeedback || [])].map(([name, value]) => [
      artists.id(name),
      value,
    ]);
    const recentArtists = readWaveArtistKeys(
      (options.recentArtists || []).slice(-40).map((artist) => ({ artist })),
    ).map((keys) => keys.map(artists.id));
    const genres = (options.libraryGenres || []).map((g) => [styles.id(g.name), g.share]);
    const aux: number[] = [];
    const artistKeys = readWaveArtistKeys(all, known);
    for (const [index, track] of all.entries()) {
      const keys = artistKeys[index].map(artists.id),
        profile = waveMusicProfile(track);
      aux.push(
        keys.length,
        ...keys,
        profile.energy,
        profile.styles.size,
        ...[...profile.styles].map(styles.id),
        ids.id(recordingKey(track)),
        Number(track.waveSeedWeight === 2),
        ...(novelty ? [Number(track.waveSeedWeight !== 0.25)] : []),
      );
    }
    const songs = encodeSongs(createWaveSongIdentifier(known).batch(all), [], [], artists);
    const numeric = [
      0x46574f53,
      modePacket ? 5 : novelty ? 4 : 3,
      waveMoodId(mood),
      Number.isNaN(limit) ? 0 : Math.max(0, Math.min(tracks.length, Math.ceil(limit))),
      Number.isFinite(options.sequenceOffset)
        ? Math.max(0, Math.floor(options.sequenceOffset!))
        : 0,
      options.discoveryAdjustment ?? 0,
      ...(novelty ? [['familiar', 'balanced', 'fresh'].indexOf(novelty)] : []),
      ...groups.map((g) => g.length),
      Number(options.libraryGenres !== undefined),
      familiar.length,
      ...familiar,
      feedback.length,
    ];
    for (const pair of feedback) numeric.push(...pair);
    numeric.push(recentArtists.length);
    for (const group of recentArtists) numeric.push(group.length, ...group);
    numeric.push(genres.length);
    for (const genre of genres) numeric.push(...genre);
    const features: number[] = [];
    for (const track of tracks) {
      features.push(
        Number(
          !track.playbackUnavailable && !isWaveNonMusic(track) && !isWaveMoodMismatch(track, mood),
        ),
        waveVersionFlags(track),
        track.source ? sources.id(track.source) + 1 : 0,
        track.duration,
        Number(Number.isFinite(track.waveRadioScore)),
        Number.isFinite(track.waveRadioScore) ? track.waveRadioScore! : 0,
        track.waveGenreScore ?? NaN,
        Number(Boolean(track.album?.title && track.album.title !== 'Single')),
        Number(isWaveRankingNonSong(track)),
        ...(modePacket
          ? [
              opening ? Math.random() : 0,
              ['library', 'same', 'nearby', 'unknown', 'familiar', 'outside'].indexOf(
                track.waveModeGroup || '',
              ) + 1,
            ]
          : []),
      );
    }
    const values = encodeNumbers([...numeric, ...aux, ...features]);
    const packet = new Uint8Array(4 + songs.length + values.length);
    if (packet.length > MAX_COMPUTE_INPUT) throw Error('Wave packet exceeds compute limit');
    new DataView(packet.buffer).setUint32(0, songs.length, true);
    packet.set(songs, 4);
    packet.set(values, 4 + songs.length);
    const result = runRustCompute('sequence_wave', packet);
    if (
      result.length % 4 ||
      result.length > Math.min(tracks.length, Math.max(0, Math.ceil(limit))) * 4
    )
      throw Error('Invalid Rust queue result');
    const view = new DataView(result.buffer, result.byteOffset, result.byteLength);
    const order = Array.from({ length: result.length / 4 }, (_, i) => {
      const packed = view.getUint32(i * 4, true);
      if (!novelty) return packed;
      // V4+ uses the low 12 bits for the candidate index and the high bits for familiarity.
      const index = packed & 0xfff;
      const category = WAVE_FAMILIARITY[packed >>> 12];
      if (!category) throw Error('Invalid Rust wave familiarity');
      familiarity?.set(index, category);
      return index;
    });
    if (order.some((i) => i >= tracks.length) || new Set(order).size !== order.length)
      throw Error('Invalid Rust queue indices');
    return order;
  });
}
