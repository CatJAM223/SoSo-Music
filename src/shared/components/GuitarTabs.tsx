import { t } from '../i18n/locale';
import { useState } from 'react';
import { Guitar, ExternalLink, Loader2 } from 'lucide-react';
import type { SongsterrTabData } from '../types';
type Props = {
  active: boolean;
  songsterrData: SongsterrTabData | null;
  hasValidChords: boolean;
  guitarPreference: 'tabs' | 'chords';
  onPreference: (mode: 'tabs' | 'chords') => void;
  onBack?: () => void;
};
export function GuitarTabs({
  active,
  songsterrData,
  hasValidChords,
  guitarPreference,
  onPreference,
  onBack,
}: Props) {
  const [tabSelection, setTabSelection] = useState<{ songId: number; index: number } | null>(null);
  const selectedTrackIndex =
    tabSelection && tabSelection.songId === songsterrData?.songId
      ? tabSelection.index
      : (songsterrData?.defaultTrackIndex ?? 0);
  const setSelectedTrackIndex = (index: number) => {
    if (songsterrData) setTabSelection({ songId: songsterrData.songId, index });
  };
  const [isTabIframeLoading, setIsTabIframeLoading] = useState<boolean>(true);
  const [tabDisplayMode, setTabDisplayMode] = useState<'player' | 'tracks'>('player');
  const hasValidTabs = Boolean(
    songsterrData && songsterrData.tracks && songsterrData.tracks.length > 0,
  );
  if (!active) return null;
  return (
    <div className="relative z-10 flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Songsterr Quick Toolbar */}
      <div className="px-6 py-2.5 bg-black/50 border-b border-white/10 flex flex-wrap items-center justify-between gap-3 text-xs shrink-0">
        <div className="flex items-center gap-2 flex-wrap">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 hover:text-white font-bold text-xs transition-all mr-1 border border-white/15"
            >
              {t('← К аккордам')}
            </button>
          )}
          {hasValidChords && hasValidTabs && (
            <div className="flex items-center p-0.5 bg-white/5 rounded-xl border border-white/10 mr-1">
              <button
                type="button"
                onClick={() => onPreference('chords')}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                  guitarPreference === 'chords'
                    ? 'bg-white/20 text-white shadow-xs'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {t('Аккорды')}
              </button>
              <button
                type="button"
                onClick={() => onPreference('tabs')}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                  guitarPreference === 'tabs'
                    ? 'bg-[#1877F2] text-white shadow-xs'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {t('Табы')}
              </button>
            </div>
          )}
          {/* Available tracks quick-select pills */}
          {songsterrData?.tracks && songsterrData.tracks.length > 0 && (
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar max-w-md py-0.5">
              {songsterrData.tracks.map((tr, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    setSelectedTrackIndex(idx);
                    setIsTabIframeLoading(true);
                  }}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold whitespace-nowrap transition-all border ${
                    idx === selectedTrackIndex
                      ? 'bg-[#1877F2] text-white border-[#1877F2] shadow-xs'
                      : 'bg-white/5 hover:bg-white/10 text-zinc-300 border-white/5'
                  }`}
                >
                  {tr.instrument || tr.name}
                </button>
              ))}
            </div>
          )}

          {songsterrData?.tracks?.[selectedTrackIndex]?.tuning && (
            <span className="px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-zinc-300 font-semibold">
              {songsterrData.tracks[selectedTrackIndex].tuning}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* Switch between embedded player and track overview list */}
          <div className="flex items-center p-0.5 bg-white/5 rounded-xl border border-white/10">
            <button
              type="button"
              onClick={() => setTabDisplayMode('player')}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                tabDisplayMode === 'player'
                  ? 'bg-[#1877F2] text-white shadow-xs'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              {t('Плеер')}
            </button>
            <button
              type="button"
              onClick={() => setTabDisplayMode('tracks')}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                tabDisplayMode === 'tracks'
                  ? 'bg-[#1877F2] text-white shadow-xs'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              {t('Дорожки (')}
              {songsterrData?.tracks?.length || 0})
            </button>
          </div>

          {songsterrData?.songsterrUrl && (
            <button
              type="button"
              onClick={() => {
                if ((window as any).desktopAPI?.openExternal) {
                  (window as any).desktopAPI.openExternal(songsterrData.songsterrUrl);
                } else {
                  window.open(songsterrData.songsterrUrl, '_blank');
                }
              }}
              title={t('Открыть на сайте Songsterr в отдельном окне браузера')}
              className="flex items-center gap-1.5 px-3 py-1 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white font-bold transition-all border border-white/10 active:scale-95"
            >
              <span>{t('В браузере')}</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Main Tabs Area */}
      {tabDisplayMode === 'player' && songsterrData?.songId ? (
        <div className="relative flex-1 w-full h-full min-h-0 bg-zinc-950">
          {isTabIframeLoading && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950/90 z-20 gap-3">
              <Loader2 className="w-8 h-8 text-[#1877F2] animate-spin" />
              <span className="text-xs text-zinc-400 font-medium">
                {t('Загрузка интерактивных таб Songsterr...')}
              </span>
            </div>
          )}
          <iframe
            key={`${songsterrData.songId}_${selectedTrackIndex}`}
            src={`https://www.songsterr.com/a/wa/song?id=${songsterrData.songId}&track=${selectedTrackIndex}`}
            title={`Songsterr Tab - ${songsterrData.title}`}
            className="w-full h-full border-0"
            allow="autoplay; fullscreen"
            onLoad={() => setIsTabIframeLoading(false)}
          />
        </div>
      ) : (
        /* Tracks List & Details */
        <div className="flex-1 overflow-y-auto custom-scrollbar p-6 space-y-5">
          <div className="max-w-3xl mx-auto space-y-5">
            {/* Track Header Card */}
            <div className="p-5 rounded-2xl bg-white/[0.03] border border-white/10 shadow-xl flex items-center justify-between">
              <div>
                <h3 className="text-lg font-black text-white">{songsterrData?.title}</h3>
                <p className="text-sm text-zinc-400">{songsterrData?.artist}</p>
              </div>
              {songsterrData?.hasPlayer && (
                <span className="px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-400 text-xs font-bold border border-emerald-500/30">
                  {t('Интерактивный плеер')}
                </span>
              )}
            </div>

            {/* Available Instrument Tracks */}
            <div>
              <h4 className="text-xs font-bold text-zinc-400 uppercase tracking-wider mb-2.5">
                {t('Дорожки табулатуры (')}
                {songsterrData?.tracks?.length || 0})
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {songsterrData?.tracks?.map((tr, idx) => {
                  const isSelected = idx === selectedTrackIndex;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        setSelectedTrackIndex(idx);
                        setTabDisplayMode('player');
                        setIsTabIframeLoading(true);
                      }}
                      className={`p-3.5 rounded-xl text-left transition-all border flex flex-col justify-between gap-1.5 ${
                        isSelected
                          ? 'bg-[#1877F2]/20 border-[#1877F2]/50 shadow-lg shadow-[#1877F2]/10 ring-1 ring-[#1877F2]/40'
                          : 'bg-white/[0.02] hover:bg-white/[0.05] border-white/5 text-zinc-300'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-sm text-white">{tr.instrument}</span>
                        {tr.difficulty !== undefined && (
                          <span className="text-[11px] font-mono text-amber-400">
                            {tr.difficulty}/10
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-zinc-400 font-medium truncate">{tr.name}</div>
                      <div className="text-[11px] text-zinc-500 font-mono">{tr.tuning}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Open Songsterr Player Callout */}
            <div className="p-6 rounded-2xl bg-linear-to-r from-blue-900/30 via-indigo-900/20 to-blue-900/30 border border-blue-500/25 text-center space-y-3">
              <Guitar className="w-9 h-9 text-[#1877F2] mx-auto" />
              <div>
                <div className="font-bold text-white text-base">
                  {t('Интерактивный плеер Songsterr')}
                </div>
                <p className="text-xs text-zinc-400 max-w-md mx-auto mt-1">
                  {t(
                    'Нотная табулатура, бегущий маркер по тактам, авто-прокрутка, регулировка темпа и микшер дорожек',
                  )}
                </p>
              </div>
              <div className="flex items-center justify-center gap-3 flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    setTabDisplayMode('player');
                    setIsTabIframeLoading(true);
                  }}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#1877F2] hover:bg-[#166fe5] text-white font-bold text-xs transition-all shadow-lg shadow-blue-600/40 active:scale-95"
                >
                  <Guitar className="w-4 h-4" />
                  <span>{t('Открыть интерактивный плеер')}</span>
                </button>
                {songsterrData?.songsterrUrl && (
                  <button
                    type="button"
                    onClick={() => {
                      if ((window as any).desktopAPI?.openExternal) {
                        (window as any).desktopAPI.openExternal(songsterrData.songsterrUrl);
                      } else {
                        window.open(songsterrData.songsterrUrl, '_blank');
                      }
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-xs transition-all border border-white/10 active:scale-95"
                  >
                    <ExternalLink className="w-4 h-4" />
                    <span>{t('В браузере')}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
