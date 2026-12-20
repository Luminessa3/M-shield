import { createContext, useContext } from 'react';

export type ThemeMode = 'light' | 'dark';

export interface ThemeState {
  mode: ThemeMode;
  toggle: () => void;
}

/** 明暗模式的开关放在最外层，布局的顶栏和图表都要读它。 */
export const ThemeContext = createContext<ThemeState>({ mode: 'light', toggle: () => undefined });

export function useTheme(): ThemeState {
  return useContext(ThemeContext);
}
