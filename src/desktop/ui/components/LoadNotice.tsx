import { RefreshCw } from 'lucide-react';
import { t } from '../../../shared/i18n/locale';

export function LoadNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4 text-sm"
    >
      <span className="flex-1">{message}</span>
      <button
        type="button"
        className="flex items-center gap-2 rounded-lg bg-[var(--theme-accent)] text-[color:var(--on-accent)] px-3 py-2 font-semibold"
        onClick={onRetry}
      >
        <RefreshCw size={16} aria-hidden="true" />
        {t('Повторить загрузку')}
      </button>
    </div>
  );
}
