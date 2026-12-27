import { requireRustCompute, waveMoodId } from '../compute/rustCore.ts';
import type { Track, WaveMood } from '../types/index.ts';

/** Only provider classification metadata is musical evidence; names and titles are not. */
export function waveMusicMetadata(value: {
  genre?: unknown;
  tags?: unknown;
  waveMetadataScope?: unknown;
}): Pick<Track, 'genre' | 'tags' | 'waveMetadataScope'> {
  const genre = typeof value.genre === 'string' ? value.genre.trim().slice(0, 100) : '';
  const tags = Array.isArray(value.tags)
    ? [
        ...new Set(
          value.tags
            .slice(0, 16)
            .filter((tag): tag is string => typeof tag === 'string')
            .map((tag) => tag.trim().slice(0, 80))
            .filter(Boolean),
        ),
      ]
    : [];
  return {
    ...(value.waveMetadataScope === 'artist' ? { waveMetadataScope: 'artist' as const } : {}),
    ...(genre ? { genre } : {}),
    ...(tags.length ? { tags } : {}),
  };
}

const STYLE_ALIASES: [string, RegExp][] = [
  ['rock', /(?:^| )(?:rock|рок)(?: |$)/u],
  ['nu metal', /(?:^| )(?:nu metal|numetal|ню метал|нью метал)(?: |$)/u],
  ['grunge', /(?:^| )(?:grunge|гранж)(?: |$)/u],
  ['metalcore', /(?:^| )(?:metalcore|металкор)(?: |$)/u],
  ['alternative rock', /(?:^| )(?:alternative rock|альтернативный рок)(?: |$)/u],
  ['indie rock', /(?:^| )(?:indie rock|инди рок)(?: |$)/u],
  ['shoegaze', /(?:^| )(?:shoegaze|шугейз)(?: |$)/u],
  ['emo', /(?:^| )(?:emo|эмо)(?: |$)/u],
  ['metal', /(?:^| )(?:metal|метал|металл)(?: |$)/u],
  ['punk', /(?:^| )(?:punk|панк)(?: |$)/u],
  ['post punk', /(?:^| )(?:post punk|postpunk|постпанк|пост панк)(?: |$)/u],
  ['hip hop', /(?:^| )(?:hip hop|hiphop|rap|trap|рэп|хип хоп|трэп)(?: |$)/u],
  ['phonk', /(?:^| )(?:phonk|фонк)(?: |$)/u],
  ['electronic', /(?:^| )(?:electronic|electronica|edm|электроника)(?: |$)/u],
  ['house', /(?:^| )(?:house|хаус)(?: |$)/u],
  ['electro house', /(?:^| )(?:electro house|электро хаус)(?: |$)/u],
  ['uplifting trance', /(?:^| )(?:uplifting trance|аплифтинг транс)(?: |$)/u],
  ['techno', /(?:^| )(?:techno|техно)(?: |$)/u],
  ['drum and bass', /(?:^| )(?:drum and bass|drum bass|dnb|d n b|драм н бейс)(?: |$)/u],
  ['dubstep', /(?:^| )(?:dubstep|дабстеп)(?: |$)/u],
  ['downtempo', /(?:^| )(?:downtempo|даунтемпо)(?: |$)/u],
  ['chillout', /(?:^| )(?:chillout|chill out|чиллаут)(?: |$)/u],
  ['dream pop', /(?:^| )(?:dream pop|дрим поп)(?: |$)/u],
  ['hardstyle', /(?:^| )(?:hardstyle|хардстайл)(?: |$)/u],
  ['hardcore', /(?:^| )(?:hardcore|хардкор)(?: |$)/u],
  ['ambient', /(?:^| )(?:ambient|эмбиент|эмбиэнт)(?: |$)/u],
  ['lo fi', /(?:^| )(?:lo fi|lofi|лоуфай)(?: |$)/u],
  ['jazz', /(?:^| )(?:jazz|джаз)(?: |$)/u],
  ['jazz funk', /(?:^| )(?:jazz funk|джаз фанк)(?: |$)/u],
  ['classical', /(?:^| )(?:classical|классика|классическая)(?: |$)/u],
  ['folk', /(?:^| )(?:folk|фолк)(?: |$)/u],
  ['acoustic', /(?:^| )(?:acoustic|акустика|акустический)(?: |$)/u],
  ['pop', /(?:^| )(?:pop|поп)(?: |$)/u],
  ['dance pop', /(?:^| )(?:dance pop|данс поп)(?: |$)/u],
  ['synthpop', /(?:^| )(?:synth ?pop|синти ?поп)(?: |$)/u],
  ['electropop', /(?:^| )(?:electro ?pop|электропоп)(?: |$)/u],
  ['acid jazz', /(?:^| )(?:acid jazz|эйсид джаз)(?: |$)/u],
  ['swing', /(?:^| )(?:swing|свинг)(?: |$)/u],
  ['progressive house', /(?:^| )(?:progressive house|прогрессив хаус)(?: |$)/u],
  ['progressive trance', /(?:^| )(?:progressive trance|прогрессив транс)(?: |$)/u],
  ['hard rock', /(?:^| )(?:hard rock|хард рок)(?: |$)/u],
  ['punk rock', /(?:^| )(?:punk rock|панк рок)(?: |$)/u],
  ['trap', /(?:^| )(?:trap|трэп)(?: |$)/u],
  ['rnb', /(?:^| )(?:rnb|r b|r and b)(?: |$)/u],
  ['soul', /(?:^| )(?:soul|соул)(?: |$)/u],
  ['reggae', /(?:^| )(?:reggae|регги)(?: |$)/u],
  ['country', /(?:^| )(?:country|кантри)(?: |$)/u],
];
export const WAVE_STYLES = STYLE_ALIASES.map(([name]) => name);

const CALM =
  /(?:^| )(?:chill|chillout|calm|relax|relaxed|relaxing|sleep|sleepy|meditation|спокойная|спокойное|расслабляющая)(?: |$)/u;
const CALM_STYLE =
  /(?:^| )(?:ambient|lo fi|lofi|лоуфай|downtempo|даунтемпо|чиллаут|эмбиент|эмбиэнт)(?: |$)/u;
const ACTIVE =
  /(?:^| )(?:energetic|energy|upbeat|aggressive|workout|dance|бодрая|бодрое|энергичная|энергичное|танцевальная)(?: |$)/u;
const ACTIVE_STYLE =
  /(?:^| )(?:hardstyle|hardcore|хардкор|хардстайл|metal|metalcore|numetal|металкор|металл|punk|phonk|dnb|drum and bass|drum bass|фонк|метал|панк|electro house|электро хаус|uplifting trance|аплифтинг транс|jazz funk|джаз фанк|данс поп)(?: |$)/u;

export interface WaveMusicProfile {
  styles: ReadonlySet<string>;
  energy: number;
  conflicting?: boolean;
}

export function waveMusicProfile(
  track: Pick<Track, 'genre' | 'tags' | 'waveMetadataScope' | 'waveMeasuredEnergy'>,
): WaveMusicProfile {
  const metadata = waveMusicMetadata(track);
  const labels = [metadata.genre || '', ...(metadata.tags || [])]
    .map((label) =>
      label
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .replace(/\bdaft punk\b/g, '')
        .trim(),
    )
    .filter(Boolean);
  const styles = new Set<string>();
  for (const [style, pattern] of STYLE_ALIASES)
    if (labels.some((label) => pattern.test(label))) styles.add(style);
  const calm = labels.some((label) => CALM.test(label));
  const active = labels.some((label) => ACTIVE.test(label));
  // Explicit mood labels take precedence over broad genre tendencies.
  const measured = track.waveMeasuredEnergy;
  if (typeof measured === 'number' && measured >= 0 && measured <= 1) {
    if (measured >= 0.72) return { styles, energy: 1 };
    if (measured <= 0.44) return { styles, energy: -1 };
  }
  const energizing =
    labels.some((label) => ACTIVE_STYLE.test(label)) ||
    ['hard rock', 'electropop', 'progressive house', 'progressive trance'].some((s) =>
      styles.has(s),
    );
  const calming = labels.some((label) => CALM_STYLE.test(label));
  if ((calm && active) || (!calm && !active && energizing && calming))
    return { styles, energy: 0, conflicting: true };
  const energy =
    calm || active ? Number(active) - Number(calm) : Number(energizing) - Number(calming);
  return { styles, energy: metadata.waveMetadataScope === 'artist' ? energy * 0.25 : energy };
}

/** Numeric mood scoring is shared with the Rust queue implementation. */
export function waveMoodScore(profile: WaveMusicProfile, mood: WaveMood): number {
  return requireRustCompute().wave_mood_score(profile.energy, waveMoodId(mood));
}
