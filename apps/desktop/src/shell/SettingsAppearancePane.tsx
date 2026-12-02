import { SelectMenu, SettingsPageHeader, SettingsRow, SettingsSection } from '@sparkii/ui';
import type { ThemeChoice } from './theme.js';

/**
 * 外观 pane 完全受控：不自己读 localStorage、也不自己落存储。
 * 抽屉里的三档控件与这里显示的是同一个选择（宿主 App 的 themeChoice），
 * 写入也走同一个 setTheme() → localStorage['sparkii-theme']。
 */
export function SettingsAppearancePane({ choice, onChange }: {
  choice: ThemeChoice;
  onChange(choice: ThemeChoice): void;
}) {
  const apply = (next: string) => {
    onChange(next === 'dark' || next === 'system' ? next : 'light');
  };

  return (
    <>
      <SettingsPageHeader title="外观" />
      <SettingsSection title="显示">
        <SettingsRow
          label="主题"
          description="立即生效，并记住你的选择；抽屉里的「外观」与这里是同一个选择。跟随系统时，随操作系统的浅色 / 深色切换自动变化。"
        >
          <SelectMenu
            aria-label="主题"
            value={choice}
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
