(() => {
  if (location.hash === '#/overlay') {
    document.documentElement.dataset.playerOverlay = '';
    return;
  }
  const accents = new Map([
    ['emerald', '#22c55e'],
    ['cyan', '#06b6d4'],
    ['blue', '#2563eb'],
    ['purple', '#8b5cf6'],
    ['orange', '#f97316'],
    ['rose', '#ec4899'],
    ['red', '#ef4444'],
    ['amber', '#eab308'],
  ]);
  const presetAccents = new Map([
    ['sakura', '#f43f5e'],
    ['weather', '#158460'],
    ['nighttrain', '#7dd3fc'],
    ['cassette', '#fbbf77'],
    ['blackhole', '#fb923c'],
  ]);
  let preset = 'default';
  let mode = 'dark';
  let weather = 'clear';
  let accent = 'emerald';
  try {
    const savedPreset = localStorage.getItem('soso_theme_preset');
    if (presetAccents.has(savedPreset) || savedPreset === 'wallpaper') preset = savedPreset;
    const savedMode = localStorage.getItem('soso_theme_mode');
    mode =
      savedMode === 'light' || savedMode === 'dark'
        ? savedMode
        : localStorage.getItem('soso_theme');
    if (localStorage.getItem('soso_weather_mode') === 'rain') weather = 'rain';
    const savedAccent = localStorage.getItem('soso_accent_color');
    if (accents.has(savedAccent)) accent = savedAccent;
  } catch {}

  const dark =
    preset === 'default' || preset === 'wallpaper'
      ? mode !== 'light'
      : preset !== 'sakura' && (preset !== 'weather' || weather === 'rain');
  const color =
    preset === 'weather' && weather === 'rain'
      ? '#38bdf8'
      : (presetAccents.get(preset) ?? accents.get(accent));
  const rgb = color
    .slice(1)
    .match(/../g)
    .map((byte) => parseInt(byte, 16))
    .join(', ');
  const root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.dataset.theme = preset;
  root.dataset.weather = weather;
  root.dataset.accent = accent;
  root.style.setProperty('--theme-accent', color);
  root.style.setProperty('--theme-accent-rgb', rgb);
  document
    .querySelector('meta[name="color-scheme"]')
    ?.setAttribute('content', dark ? 'dark' : 'light');
})();
