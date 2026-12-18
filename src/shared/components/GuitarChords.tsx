import { t } from '../i18n/locale';
import React, { useState, useMemo } from 'react';
import { Music, Guitar, BookOpen, ChevronDown, ChevronUp } from 'lucide-react';
import { CatLoader } from './CatLoader';
import { GuitarChordDiagram } from './GuitarChordDiagram';
import { formatSectionHeader } from './chordDb';
import { transposeChordsInText } from '../utils/chordTransposer';
import type { GuitarChordData } from '../types';
type Props = {
  active: boolean;
  title?: string;
  chordsData: GuitarChordData | null;
  loadingChords: boolean;
  themeHex: string;
  themeRgb: string;
  transposeSemitones: number;
  onTranspose: React.Dispatch<React.SetStateAction<number>>;
  onShowTabs?: () => void;
};
export function GuitarChords({
  active,
  title,
  chordsData,
  loadingChords,
  themeHex,
  themeRgb,
  transposeSemitones,
  onTranspose,
  onShowTabs,
}: Props) {
  const [chordsFontSize, setChordsFontSize] = useState<number>(14);
  const [showChordDiagrams, setShowChordDiagrams] = useState<boolean>(false);
  // Processed chords content with transposition for full sheet
  const transposedChordsContent = useMemo(() => {
    if (!chordsData || !chordsData.rawContent) return '';
    return transposeChordsInText(chordsData.rawContent, transposeSemitones);
  }, [chordsData, transposeSemitones]);

  // Extract unique chords used in this song for the Chord Library Diagrams Bar
  const uniqueSongChords = useMemo(() => {
    if (!transposedChordsContent) return [];
    const matches = transposedChordsContent.match(/\[ch\]([^\[]+)\[\/ch\]/g) || [];
    const rawSet = Array.from(new Set(matches.map((c) => c.slice(4, -5).trim())));
    return rawSet.filter((c) => c.length > 0);
  }, [transposedChordsContent]);
  if (!active) return null;
  return (
    <div className="relative z-10 flex-1 flex flex-col min-h-0">
      {/* Chords Quick Toolbar */}
      <div className="px-6 py-2.5 bg-black/50 border-b border-white/10 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          {uniqueSongChords.length > 0 && (
            <button
              onClick={() => setShowChordDiagrams((prev) => !prev)}
              style={{
                backgroundColor: showChordDiagrams ? themeHex : undefined,
                color: showChordDiagrams ? '#000000' : themeHex,
                borderColor: showChordDiagrams ? themeHex : `rgba(${themeRgb}, 0.35)`,
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold transition-all border ${
                showChordDiagrams ? 'shadow-md shadow-black/40' : 'bg-white/5 hover:bg-white/10'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>
                {t('Схемы аккордов (')}
                {uniqueSongChords.length})
              </span>
              {showChordDiagrams ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>
          )}

          {chordsData?.key && (
            <span
              style={{
                backgroundColor: `rgba(${themeRgb}, 0.15)`,
                borderColor: `rgba(${themeRgb}, 0.35)`,
                color: themeHex,
              }}
              className="px-2.5 py-1 rounded-lg border font-bold"
            >
              {t('Тональность: ')}
              <strong className="text-white">{chordsData.key}</strong>
            </span>
          )}
          {chordsData?.tuning && (
            <span className="px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-zinc-300 font-semibold">
              {t('Строй: ')}
              <strong className="text-white">{chordsData.tuning}</strong>
            </span>
          )}
          {typeof chordsData?.capo === 'number' && (
            <span className="px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-zinc-300 font-semibold">
              {t('Каподастр:')}{' '}
              <strong className="text-white">
                {chordsData.capo > 0 ? t('{0} лад', chordsData.capo) : t('Нет')}
              </strong>
            </span>
          )}
        </div>

        {/* Right: Controls (Transpose, Autoscroll, Font Size) */}
        <div className="flex items-center gap-3 flex-wrap">
          {/* Transpose Controls */}
          <div className="flex items-center gap-1 bg-white/5 px-2 py-1 rounded-xl border border-white/10">
            <span className="text-[11px] text-zinc-400 font-semibold pr-1">
              {t('Транспонирование:')}
            </span>
            <button
              onClick={() => onTranspose((prev) => prev - 1)}
              title={t('На полутон ниже')}
              className="w-6 h-6 rounded-lg bg-white/10 hover:bg-white/20 text-white font-black flex items-center justify-center active:scale-90"
            >
              -
            </button>
            <span className="px-1.5 font-mono font-bold text-amber-400 min-w-[28px] text-center">
              {transposeSemitones === 0
                ? '0'
                : transposeSemitones > 0
                  ? `+${transposeSemitones}`
                  : transposeSemitones}
            </span>
            <button
              onClick={() => onTranspose((prev) => prev + 1)}
              title={t('На полутон выше')}
              className="w-6 h-6 rounded-lg bg-white/10 hover:bg-white/20 text-white font-black flex items-center justify-center active:scale-90"
            >
              +
            </button>
            {transposeSemitones !== 0 && (
              <button
                onClick={() => onTranspose(0)}
                title={t('Сбросить в оригинал')}
                className="ml-1 text-[10px] text-zinc-400 hover:text-white underline"
              >
                {t('Сброс')}
              </button>
            )}
          </div>

          {/* Font Size */}
          <div className="flex items-center gap-1 bg-white/5 px-2 py-1 rounded-xl border border-white/10">
            <button
              onClick={() => setChordsFontSize((prev) => Math.max(12, prev - 1))}
              title={t('Уменьшить шрифт')}
              className="w-5 h-5 rounded hover:bg-white/10 text-zinc-300 hover:text-white font-bold flex items-center justify-center"
            >
              A-
            </button>
            <span className="text-[10px] font-mono text-zinc-400">{chordsFontSize}px</span>
            <button
              onClick={() => setChordsFontSize((prev) => Math.min(22, prev + 1))}
              title={t('Увеличить шрифт')}
              className="w-5 h-5 rounded hover:bg-white/10 text-zinc-300 hover:text-white font-bold flex items-center justify-center"
            >
              A+
            </button>
          </div>
        </div>
      </div>

      {/* CHORD DIAGRAMS CAROUSEL BAR */}
      {showChordDiagrams && uniqueSongChords.length > 0 && (
        <div className="px-6 py-3 bg-zinc-950/80 border-b border-white/10 overflow-x-auto flex items-center gap-3 no-scrollbar animate-fade-in shadow-inner">
          {uniqueSongChords.map((chord) => (
            <div key={chord} className="shrink-0">
              <GuitarChordDiagram chord={chord} size="sm" />
            </div>
          ))}
        </div>
      )}

      {/* Chords Body Area with Strict Character Grid Alignment */}
      <div
        className="flex-1 overflow-x-auto overflow-y-auto p-6 sm:p-10 select-text leading-relaxed no-scrollbar"
        style={{
          fontSize: `${chordsFontSize}px`,
          fontFamily: `'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Consolas', 'Courier New', monospace`,
          lineHeight: '1.7',
        }}
      >
        {loadingChords ? (
          <CatLoader message={t('Поиск аккордов...')} size="md" className="py-24" />
        ) : !chordsData || !chordsData.rawContent ? (
          <div className="py-24 space-y-4 max-w-sm mx-auto text-center font-sans">
            <div className="w-16 h-16 rounded-3xl bg-amber-500/10 text-amber-400 flex items-center justify-center mx-auto ring-1 ring-amber-500/20">
              <Guitar className="w-8 h-8 opacity-60" />
            </div>
            <h3 className="text-lg font-bold text-white">{t('Аккорды пока не найдены')}</h3>
            <p className="text-xs text-zinc-400 leading-relaxed font-normal">
              {t('Для трека «')}
              {title}
              {t('» не удалось автоматически подобрать проверенные аккорды.')}
            </p>
            {onShowTabs && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onShowTabs}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-2xl bg-[#1877F2] hover:bg-[#1877F2]/90 text-white font-bold text-xs shadow-xl hover:scale-105 active:scale-95 transition-all cursor-pointer"
                >
                  <Music className="w-4 h-4" />
                  <span>{t('Открыть табы Songsterr для этого трека')}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="max-w-3xl mx-auto space-y-0.5 font-mono whitespace-pre">
            {transposedChordsContent.split('\n').map((rawLine, lineIdx) => {
              // Sanitize line: clean HTML entities, bbcode tags
              const line = rawLine
                .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
                .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
                .replace(/&quot;/g, '"')
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&#039;/g, "'")
                .replace(/&#39;/g, "'")
                .replace(/&apos;/g, "'")
                .replace(/&#x27;/g, "'")
                .replace(/&nbsp;/g, ' ')
                .replace(/&laquo;/g, '«')
                .replace(/&raquo;/g, '»')
                .replace(/&ndash;/g, '–')
                .replace(/&mdash;/g, '—')
                .replace(/\[\/?(b|i|u|s|sub|sup)\]/gi, '');

              const cleanLine = line.trim();

              // Section headers translated to clean Russian (Verse -> Куплет, Chorus -> Припев, etc.)
              if (
                /^\[(intro|verse|versus|chorus|bridge|solo|outro|pre-chorus|interlude|hook|куплет|припев|вступление|проигрыш|кода)[^\]]*\]$/i.test(
                  cleanLine,
                )
              ) {
                const russianHeader = formatSectionHeader(cleanLine);
                return (
                  <div key={lineIdx} className="pt-6 pb-1 font-sans">
                    <span
                      style={{
                        background: `linear-gradient(to right, rgba(${themeRgb}, 0.25), rgba(${themeRgb}, 0.1), transparent)`,
                        borderColor: `rgba(${themeRgb}, 0.4)`,
                        color: themeHex,
                      }}
                      className="inline-block px-3.5 py-1 rounded-xl font-sans font-black text-xs uppercase tracking-wider border shadow-md"
                    >
                      {russianHeader}
                    </span>
                  </div>
                );
              }

              // Format chords marked with [ch]...[/ch]
              const parts = line.split(/(\[ch\][^\[]+\[\/ch\]|\[tab\][\s\S]*?\[\/tab\])/g);
              return (
                <div
                  key={lineIdx}
                  className="min-h-[1.5em] leading-relaxed text-zinc-200 font-mono whitespace-pre"
                >
                  {parts.map((part, partIdx) => {
                    if (part.startsWith('[ch]') && part.endsWith('[/ch]')) {
                      const chord = part.slice(4, -5);
                      return (
                        <span
                          key={partIdx}
                          title={t('Аккорд: {0}', chord)}
                          onClick={() => setShowChordDiagrams(true)}
                          style={{
                            color: themeHex,
                            backgroundColor: `rgba(${themeRgb}, 0.18)`,
                          }}
                          className="font-bold px-0.5 rounded text-[1em] hover:brightness-125 transition-all cursor-pointer"
                        >
                          {chord}
                        </span>
                      );
                    }
                    // Remove tab wrappers
                    const cleanPart = part.replace(/\[\/?tab\]/g, '');
                    return <span key={partIdx}>{cleanPart}</span>;
                  })}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
