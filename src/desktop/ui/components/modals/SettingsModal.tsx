import { SettingsShortcuts } from './SettingsShortcuts';
import { usePrivateModeSettings } from '../../hooks/usePrivateModeSettings';
import { useLocale } from '../../../../shared/i18n/useLocale';
import { t } from '../../../../shared/i18n/locale';
import React, { useState, useId } from 'react';
import {
  X,
  House,
  Palette,
  Keyboard,
  Play,
  ChartNoAxesColumn,
  Plug,
  CodeXml,
  Database,
  Info,
} from 'lucide-react';
import { useTheme } from '../../../../shared/context/ThemeContext';
import { useAudioState } from '../../../../shared/context/AudioContext';
import { platformBridge } from '../../../../shared/bridge/platformBridge';
import { SettingsAbout } from './SettingsAbout';
import { SettingsOverview } from './SettingsOverview';
import { SettingsAppearance } from './SettingsAppearance';
import { SettingsStats } from './SettingsStats';
import { SettingsLibraryTaste } from '../../../../shared/components/settings/SettingsLibraryTaste';
import { useNativeModal } from '../../../../shared/hooks/useNativeModal';
import './SettingsModal.css';
import { SettingsData } from './SettingsData';
import { SettingsApi } from './SettingsApi';
import { SettingsAudio } from './SettingsAudio';
import { SettingsIntegrations } from './SettingsIntegrations';
import { useSettingsStats } from '../../hooks/useSettingsStats';
import { useSettingsCache } from '../../hooks/useSettingsCache';
interface SettingsModalProps {
  initialTab?: SettingsTab;
  isOpen: boolean;
  onClose: () => void;
}

type SettingsTab =
  | 'general'
  | 'shortcuts'
  | 'appearance'
  | 'audio'
  | 'stats'
  | 'integrations'
  | 'api'
  | 'data'
  | 'about';

const SETTINGS_TABS: { id: SettingsTab; label: string }[] = [
  { id: 'general', label: 'Обзор' },
  { id: 'appearance', label: 'Внешний вид' },
  { id: 'shortcuts', label: 'Горячие клавиши' },
  { id: 'audio', label: 'Воспроизведение' },
  { id: 'stats', label: 'Статистика' },
  { id: 'integrations', label: 'Интеграции' },
  { id: 'api', label: 'API' },
  { id: 'data', label: 'Данные' },
  { id: 'about', label: 'О приложении' },
];
const SETTINGS_TAB_ICONS = {
  general: House,
  appearance: Palette,
  shortcuts: Keyboard,
  audio: Play,
  stats: ChartNoAxesColumn,
  integrations: Plug,
  api: CodeXml,
  data: Database,
  about: Info,
};

export function SettingsModal({ isOpen, onClose, initialTab = 'general' }: SettingsModalProps) {
  useLocale();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [focusedTab, setFocusedTab] = useState<SettingsTab>(initialTab);
  const settingsId = useId();
  const settingsDialog = useNativeModal();
  const privacy = usePrivateModeSettings(isOpen);
  const { themeMode, setWallpaperPath } = useTheme();
  const { crossfadeDuration } = useAudioState();
  const [isDiscordEnabled, setIsDiscordEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('soso_discord_rpc');
      return saved !== 'false';
    } catch {
      return true;
    }
  });

  const cache = useSettingsCache(isOpen);
  const { listeningStats, lastListenedTrack, isLoadingStats, loadListeningStats } =
    useSettingsStats(isOpen, activeTab === 'general' || activeTab === 'stats' ? activeTab : null);
  const handleToggleDiscord = () => {
    const next = !isDiscordEnabled;
    setIsDiscordEnabled(next);
    localStorage.setItem('soso_discord_rpc', String(next));
    platformBridge.toggleDiscordRpc(next);
    window.dispatchEvent(new Event('soso:discord-rpc-changed'));
  };

  const handleRestartTour = () => {
    try {
      localStorage.removeItem('soso_onboarding_completed');
    } catch {}
    onClose();
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent('soso:restart-tour'));
    }, 200);
  };

  const handleSelectWallpaper = async () => {
    if (!window.desktopAPI?.selectWallpaperVideo) return;
    try {
      const selected = await window.desktopAPI.selectWallpaperVideo();
      if (selected && selected.success && selected.filePath) {
        setWallpaperPath(selected.filePath);
      }
    } catch (e) {
      console.error('Failed to select wallpaper:', e);
    }
  };

  // 1. Export JSON
  const handleTabsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tabs = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;

    let next: number;
    switch (event.key) {
      case 'ArrowUp':
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case 'ArrowDown':
        next = (index + 1) % tabs.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setFocusedTab(SETTINGS_TABS[next].id);
    tabs[next].focus();
  };

  if (!isOpen) return null;

  return (
    <dialog
      ref={settingsDialog}
      aria-labelledby={`${settingsId}-title`}
      className="settings-modal settings-redesign animate-fade-in select-none overflow-hidden"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <div className="settings-modal-header flex items-center justify-between shrink-0">
        <h2 id={`${settingsId}-title`}>{t('Настройки')}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('Закрыть настройки')}
          className="settings-close"
        >
          <X className="w-6 h-6" />
        </button>
      </div>
      <div
        role="tablist"
        aria-orientation="vertical"
        aria-label={t('Категории настроек')}
        className="settings-tabs"
        onKeyDown={handleTabsKeyDown}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTab(activeTab);
        }}
      >
        {SETTINGS_TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          const Icon = SETTINGS_TAB_ICONS[tab.id];
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`${settingsId}-tab-${tab.id}`}
              aria-controls={`${settingsId}-panel-${tab.id}`}
              title={t(tab.label)}
              aria-selected={isActive}
              tabIndex={focusedTab === tab.id ? 0 : -1}
              onFocus={() => setFocusedTab(tab.id)}
              onClick={() => {
                setActiveTab(tab.id);
                setFocusedTab(tab.id);
              }}
              className={isActive ? 'active' : ''}
            >
              <Icon size={21} aria-hidden="true" />
              <span>{t(tab.label)}</span>
            </button>
          );
        })}
      </div>

      {SETTINGS_TABS.filter(({ id }) => id !== activeTab).map(({ id }) => (
        <div
          key={id}
          role="tabpanel"
          id={`${settingsId}-panel-${id}`}
          aria-labelledby={`${settingsId}-tab-${id}`}
          hidden
        />
      ))}
      <div
        key={`active-${activeTab}`}
        role="tabpanel"
        id={`${settingsId}-panel-${activeTab}`}
        aria-labelledby={`${settingsId}-tab-${activeTab}`}
        tabIndex={0}
        className="settings-modal-content overflow-y-auto flex-1 min-h-0"
      >
        {activeTab === 'general' && (
          <SettingsOverview
            privacy={privacy}
            stats={listeningStats}
            themeLabel={themeMode === 'dark' ? t('Тёмная') : t('Светлая')}
            cacheLabel={cache.cacheStats.formattedSize}
            crossfadeLabel={crossfadeDuration === 0 ? t('Выключен') : crossfadeDuration + t(' сек')}
            integrationsLabel={isDiscordEnabled ? t('Включён') : t('Выключен')}
          />
        )}
        {activeTab === 'shortcuts' && <SettingsShortcuts />}
        {activeTab === 'about' && <SettingsAbout privateMode={privacy?.active ?? false} />}
        {activeTab === 'appearance' && (
          <SettingsAppearance
            onSelectWallpaper={handleSelectWallpaper}
            onRestartTour={handleRestartTour}
          />
        )}
        {activeTab === 'audio' && <SettingsAudio />}
        {activeTab === 'stats' && (
          <>
            <SettingsStats
              stats={listeningStats}
              isLoading={isLoadingStats}
              lastTrack={lastListenedTrack}
            />
            <SettingsLibraryTaste active={isOpen} />
          </>
        )}
        <SettingsApi active={activeTab === 'api'} />
        <SettingsIntegrations
          active={activeTab === 'integrations'}
          isDiscordEnabled={isDiscordEnabled}
          onToggleDiscord={handleToggleDiscord}
        />
        <SettingsData
          active={activeTab === 'data'}
          cache={cache}
          loadListeningStats={loadListeningStats}
        />
      </div>
    </dialog>
  );
}
