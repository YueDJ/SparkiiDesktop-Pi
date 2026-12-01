import { useState } from 'react';
import { SelectMenu, SettingsPageHeader, SettingsRow, SettingsSection } from '@sparkii/ui';
import { readSavedTheme, setTheme, type ThemeChoice } from './theme.js';

export function SettingsAppearancePane() {
  const [theme, setThemeState] = useState<ThemeChoice>(() => readSavedTheme());

  const apply = (next: string) => {
    const choice: ThemeChoice = next === 'dark' || next === 'system' ? next : 'light';
    setThemeState(choice);
    setTheme(choice);
  };

  return (
    <>
      <SettingsPageHeader title="外观" />
      <SettingsSection title="显示">
        <SettingsRow
          label="主题"
          description="立即生效，并记住你的选择。跟随系统时，随操作系统的浅色 / 深色切换自动变化。"
        >
          <SelectMenu
            aria-label="主题"
            value={theme}
            options={[
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' },
              { value: 'system', label: '跟随系统' },
            ]}
            onChange={apply}
          />
        </SettingsRow>
      </SettingsSection>
    </>
  );
}
