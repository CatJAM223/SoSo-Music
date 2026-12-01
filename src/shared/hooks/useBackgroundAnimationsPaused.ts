import { useTheme } from '../context/ThemeContext';
import { useAnimationsPaused } from './useAnimationsPaused';
import { useWindowVisible } from './useWindowVisible';

export function useBackgroundAnimationsPaused(): boolean {
  const { pauseBackgroundOnBlur } = useTheme();
  const animationsPaused = useAnimationsPaused();
  const visible = useWindowVisible();
  return !visible || (pauseBackgroundOnBlur && animationsPaused);
}
