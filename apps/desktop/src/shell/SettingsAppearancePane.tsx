import { SettingsPageHeader, SettingsRow, SettingsSection } from '@sparkii/ui';
import type { ThemeChoice } from './theme.js';

/** 三档的展示文案：控件与预览卡共用同一份定义，改字只改这里。 */
const CHOICES: ReadonlyArray<{
  value: ThemeChoice;
  label: string;
  /** 未选中时右侧的说明。 */
  hint: string;
  preview: 'light' | 'dark' | 'system';
}> = [
  { value: 'light', label: '浅色', hint: '可选', preview: 'light' },
  { value: 'dark', label: '深色', hint: '可选', preview: 'dark' },
  { value: 'system', label: '跟随系统', hint: '随操作系统', preview: 'system' },
];

/**
 * 外观 pane 完全受控：不自己读 localStorage、也不自己落存储。
 * 抽屉里的三档控件与这里显示的是同一个选择（宿主 App 的 themeChoice），
 * 写入也走同一个 setTheme() → localStorage['sparkii-theme']。
 *
 * 三段控件与三张预览卡也是同一个选择：点哪边都调 onChange，立即生效、不跳页。
 */
export function SettingsAppearancePane({ choice, onChange }: {
  choice: ThemeChoice;
  onChange(choice: ThemeChoice): void;
}) {
  return (
    <>
      <SettingsPageHeader title="外观" />
      <SettingsSection title="显示">
        <SettingsRow
          label="主题"
          description="立即生效，并记住你的选择；抽屉里的「外观」与这里是同一个选择。跟随系统时，随操作系统的浅色 / 深色切换自动变化。"
        >
          <div className="ui-seg" role="radiogroup" aria-label="主题">
            {CHOICES.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={choice === option.value}
                className={`ui-seg-btn${choice === option.value ? ' is-on' : ''}`}
                onClick={() => onChange(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </SettingsRow>

        {/* 预览卡：三列等宽，mini 里的配色是固定的浅 / 深值，不随当前主题反转。 */}
        <div className="ui-theme-previews" role="group" aria-label="主题预览">
          {CHOICES.map((option) => {
            const current = choice === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={current}
                className={`ui-theme-card${current ? ' is-current' : ''}`}
                onClick={() => onChange(option.value)}
              >
                <span className={`ui-theme-mini ui-theme-mini--${option.preview}`} aria-hidden="true">
                  <span className="ui-theme-mini-bar" />
                  <span className="ui-theme-mini-body">
                    <span className="ui-theme-mini-rail" />
                    <span className="ui-theme-mini-main">
                      <i className="ui-theme-mini-hero" />
                      <i className="ui-theme-mini-line" />
                      <i className="ui-theme-mini-line" />
                      <i className="ui-theme-mini-line" />
                    </span>
                  </span>
                </span>
                <span className="ui-theme-card-label">
                  <span className="ui-theme-card-name">{option.label}</span>
                  <span className="ui-theme-card-state">{current ? '当前' : option.hint}</span>
                </span>
              </button>
            );
          })}
        </div>
      </SettingsSection>
    </>
  );
}
