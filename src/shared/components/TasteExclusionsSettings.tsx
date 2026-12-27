import { useState } from 'react';
import { ListMusic, Music } from 'lucide-react';
import { t } from '../i18n/locale';
import { useTastePolicy, refreshTastePolicy } from '../hooks/useTastePolicy';
import { useYouTubeAvailability } from '../hooks/useYouTubeAvailability';
import { isYouTubeItemDisabled } from '../services/youtubeAvailability';
import { TasteContextMenu } from './TasteContextMenu';
import './TasteExclusionsSettings.css';

// Playlist-wide rules are not individual tracks. Disabled YouTube rows are inert,
// so their restore action must also be reachable outside the playback table.
export function OtherTasteExclusions({ query }: { query: string }) {
  const policy = useTastePolicy();
  const youtubeDisabled = useYouTubeAvailability();
  const [failed, setFailed] = useState(false);
  if (policy.revision < 0)
    return (
      <button type="button" onClick={() => void refreshTastePolicy().catch(() => setFailed(true))}>
        {failed && t('Не удалось загрузить настройки вкуса.')} {t('Повторить')}
      </button>
    );
  const rules = policy.exclusions.filter(
    (rule) =>
      (rule.scope === 'playlist' || isYouTubeItemDisabled(rule, youtubeDisabled)) &&
      (!query || (rule.label || rule.id).toLowerCase().includes(query)),
  );
  if (!rules.length) return null;
  return (
    <section className="taste-exclusions">
      <h2 className="mb-2 text-sm font-bold">{t('Исключения из профиля вкуса')}</h2>
      {rules.map((rule) => {
        const Icon = rule.scope === 'playlist' ? ListMusic : Music;
        return (
          <div
            key={rule.scope + ':' + rule.id}
            className="flex items-center gap-3 px-4 py-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800"
          >
            <Icon size={18} aria-hidden />
            <span className="truncate flex-1 text-sm">{rule.label || rule.id}</span>
            <TasteContextMenu scope={rule.scope} id={rule.id} label={rule.label} />
          </div>
        );
      })}
    </section>
  );
}
