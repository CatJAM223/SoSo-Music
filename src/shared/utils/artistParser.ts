import { readSongMetadata, songMetadataMode } from '../compute/songMetadata.ts';

export function parseMultiArtists(rawName: string): string[] {
  if (typeof rawName !== 'string' || !rawName) return [];
  return readSongMetadata(songMetadataMode.splitArtists, [{ artist: rawName }])[0].names;
}

export function extractAllArtists(trackOrArtist: any, titleStr?: string): string[] {
  let artist = '';
  let title = '';
  if (typeof trackOrArtist === 'string') {
    artist = trackOrArtist;
    title = titleStr || '';
  } else if (trackOrArtist && typeof trackOrArtist === 'object') {
    artist =
      typeof trackOrArtist.artist === 'object'
        ? trackOrArtist.artist?.name || ''
        : typeof trackOrArtist.artist === 'string'
          ? trackOrArtist.artist
          : trackOrArtist.name || '';
    title = trackOrArtist.title || titleStr || '';
  }
  return readSongMetadata(songMetadataMode.artistNames, [{ artist, title }])[0].names;
}

export function parseArtists(rawName: string | any, titleStr?: string): { name: string }[] {
  return extractAllArtists(rawName, titleStr).map((name) => ({ name }));
}

export function normalizeText(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
    .trim();
}

export function cleanTitleForMatching(rawTitle: string): string {
  return (rawTitle || '')
    .replace(
      /\([^)]*(feat|remaster|live|deluxe|version|edit|edition|mono|stereo|official)[^)]*\)/gi,
      '',
    )
    .replace(
      /\[[^\]]*(feat|remaster|live|deluxe|version|edit|edition|mono|stereo|official)[^\]]*\]/gi,
      '',
    )
    .replace(/-\s*(remaster|live|deluxe|radio|single).*/gi, '')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isArtistMatch(cand: any, targetArtist: string): boolean {
  if (!cand || !targetArtist) return false;
  const normTarget = normalizeText(targetArtist);
  if (!normTarget) return true;

  const candArtistName =
    typeof cand.artist === 'object' ? cand.artist?.name : cand.artist || cand.user?.username || '';
  const candTitle = cand.title || '';
  const candPublisherArtist = cand.publisher_metadata?.artist || '';

  const normCandArtist = normalizeText(candArtistName);
  const normCandPub = normalizeText(candPublisherArtist);
  const normCandTitle = normalizeText(candTitle);

  // 1. Direct artist / username / publisher match
  if (
    normCandArtist &&
    (normCandArtist.includes(normTarget) || normTarget.includes(normCandArtist))
  ) {
    return true;
  }
  if (normCandPub && (normCandPub.includes(normTarget) || normTarget.includes(normCandPub))) {
    return true;
  }

  // 2. Artist name inside candidate title (e.g. "Headplate - Jump The Bridge", "Delicate (Headplate)")
  if (normCandTitle.includes(normTarget)) {
    return true;
  }

  // 3. Multi-artist checks (for collabs like 'Artist1 & Artist2' or 'feat. Artist')
  const targetParts = targetArtist
    .split(/[,&/]|\\bfeat\\.?\\b|\\bwith\\b/i)
    .map(normalizeText)
    .filter(Boolean);
  for (const p of targetParts) {
    if (
      p.length >= 3 &&
      (normCandArtist.includes(p) || normCandTitle.includes(p) || normCandPub.includes(p))
    ) {
      return true;
    }
  }

  return false;
}

export function isTitleMatch(candTitle: string, targetTitle: string): boolean {
  if (!candTitle || !targetTitle) return false;
  const cleanTarget = normalizeText(cleanTitleForMatching(targetTitle));
  const cleanCand = normalizeText(cleanTitleForMatching(candTitle));
  if (!cleanTarget) return true;

  // Direct normalized substring match
  if (cleanCand.includes(cleanTarget) || cleanTarget.includes(cleanCand)) {
    return true;
  }

  // Word token overlap match (>= 75% of meaningful target words)
  const targetWords = cleanTitleForMatching(targetTitle)
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  if (targetWords.length === 0) return true;
  const candLower = candTitle.toLowerCase();
  const matchedWords = targetWords.filter((w) => candLower.includes(w));
  return matchedWords.length / targetWords.length >= 0.75;
}

/**
 * Normalizes artist profile details ensuring topTracks and albums are safe arrays
 */
export function normalizeArtistDetails(res: any): any {
  if (!res) return null;
  return {
    ...res,
    topTracks: Array.isArray(res.topTracks) ? res.topTracks : [],
    albums: Array.isArray(res.albums) ? res.albums : [],
  };
}
