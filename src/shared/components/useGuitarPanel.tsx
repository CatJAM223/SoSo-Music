import { useEffect, useState, useMemo } from 'react';
import { useAudioState } from '../context/AudioContext';
import { useGuitarData } from '../hooks/useGuitarData';
import { useTheme, ACCENT_COLOR_OPTIONS } from '../context/ThemeContext';
import { transposeChordsInText } from '../utils/chordTransposer';
import { GuitarChords } from './GuitarChords';
import { GuitarTabs } from './GuitarTabs';

export function useGuitarPanel(active: boolean) {
  const { currentTrack } = useAudioState();
  const { chordsData, loadingChords, songsterrData } = useGuitarData({ track: currentTrack });
  const { accentColor } = useTheme();
  const accentOption =
    ACCENT_COLOR_OPTIONS.find((a) => a.id === accentColor) || ACCENT_COLOR_OPTIONS[0];
  const themeHex = accentOption?.color || '#22c55e';
  const themeRgb = accentOption?.rgb || '34, 197, 94';

  const [guitarPreference, setGuitarPreference] = useState<'chords' | 'tabs'>(() => {
    try {
      return (localStorage.getItem('soso_guitar_mode') as 'chords' | 'tabs') || 'chords';
    } catch {
      return 'chords';
    }
  });

  // Real-time synchronization of settings across open modals and storage
  useEffect(() => {
    const handleSettingsUpdate = () => {
      try {
        setGuitarPreference(
          (localStorage.getItem('soso_guitar_mode') as 'chords' | 'tabs') || 'chords',
        );
      } catch {}
    };

    handleSettingsUpdate();

    window.addEventListener('soso:settings-changed', handleSettingsUpdate);
    window.addEventListener('storage', handleSettingsUpdate);
    return () => {
      window.removeEventListener('soso:settings-changed', handleSettingsUpdate);
      window.removeEventListener('storage', handleSettingsUpdate);
    };
  }, []);

  // Chords State
  const [transposeSemitones, setTransposeSemitones] = useState<number>(0);
  const [trackTabOverride, setTrackTabOverride] = useState<boolean>(false);

  useEffect(() => {
    setTrackTabOverride(false);
    setTransposeSemitones(0);
  }, [currentTrack?.id]);

  const hasValidChords = Boolean(
    chordsData && chordsData.rawContent && chordsData.rawContent.trim().length > 0,
  );
  const hasValidTabs = Boolean(
    songsterrData && songsterrData.tracks && songsterrData.tracks.length > 0,
  );

  const effectiveGuitarMode = trackTabOverride && hasValidTabs ? 'tabs' : guitarPreference;

  const switchGuitarPreference = (mode: 'chords' | 'tabs') => {
    setGuitarPreference(mode);
    try {
      localStorage.setItem('soso_guitar_mode', mode);
      window.dispatchEvent(
        new CustomEvent('soso:settings-changed', {
          detail: { key: 'soso_guitar_mode', value: mode },
        }),
      );
    } catch {}
  };

  const tab = useMemo(
    () => transposeChordsInText(chordsData?.rawContent ?? '', transposeSemitones),
    [chordsData, transposeSemitones],
  );
  return {
    available: hasValidTabs || hasValidChords,
    tab,
    panel: (
      <>
        <GuitarChords
          active={active && effectiveGuitarMode === 'chords'}
          title={currentTrack?.title}
          chordsData={chordsData}
          loadingChords={loadingChords}
          themeHex={themeHex}
          themeRgb={themeRgb}
          transposeSemitones={transposeSemitones}
          onTranspose={setTransposeSemitones}
          onShowTabs={hasValidTabs ? () => setTrackTabOverride(true) : undefined}
        />
        <GuitarTabs
          key={currentTrack?.id}
          active={active && effectiveGuitarMode === 'tabs'}
          songsterrData={songsterrData}
          hasValidChords={hasValidChords}
          guitarPreference={guitarPreference}
          onPreference={switchGuitarPreference}
          onBack={trackTabOverride ? () => setTrackTabOverride(false) : undefined}
        />
      </>
    ),
  };
}
