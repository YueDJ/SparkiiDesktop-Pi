import { useEffect, useState } from 'react';
import { Button, SettingsPageHeader, SettingsSection, useErrors } from '@sparkii/ui';
import { useConfirmModal } from '../../shared/feedback/index.js';

export type UserSkillRow = {
  name: string;
  description: string;
  hasScripts: boolean;
  warnings: string[];
  kind?: 'skill' | 'pack';
  skillCount?: number;
};

export type SkillsPaneApi = {
  listUserSkills?(): Promise<{ agent: { id: string; name: string } | null; skills: UserSkillRow[] }>;
  previewUserSkill?(sourceDir: string): Promise<
    | { ok: true; skill: UserSkillRow; destName: string }
    | { ok: false; reason: string; diagnostics?: string[] }
  >;
  chooseSkillFolder?(): Promise<{ path?: string }>;
  importUserSkill?(opts: { sourceDir: string; overwrite?: boolean }): Promise<
    { ok: true; name: string } | { ok: false; reason: string; name?: string; diagnostics?: string[] }
  >;
  uninstallUserSkill?(opts: { name: string }): Promise<{ ok: true } | { ok: false; reason: string }>;
  openUserSkillsDir?(): Promise<{ ok: true; path: string } | { ok: false; reason: string }>;
};

const REASON_TEXT: Record<string, string> = {
  'not-skill-root': '所选文件夹不是技能或技能包（需要 SKILL.md，或含 skills/ / Pi 技能包）',
  'invalid-skill': '无法加载该技能（缺少可用的 description）',
  exists: '已存在同名技能',
  overlap: '源路径与技能库重叠，无法导入',
  'not-found': '未找到该技能',
  'no-user-library': '未配置用户技能库',
  'bad-name': '技能名称不合法',
  unavailable: '无法读取所选文件夹',
};

function reasonMessage(reason: string, diagnostics?: string[]): string {
  const base = REASON_TEXT[reason] ?? `操作失败：${reason}`;
  if (diagnostics?.length) return `${base}：${diagnostics.join('；')}`;
  return base;
}

export function SettingsSkillsPane({ api }: { api?: SkillsPaneApi }) {
  const { reportError } = useErrors();
  const [agent, setAgent] = useState<{ id: string; name: string } | null>(null);
  const [skills, setSkills] = useState<UserSkillRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const confirm = useConfirmModal();

  const refresh = async () => {
    if (!api?.listUserSkills) {
      setAgent(null);
      setSkills([]);
      setLoaded(true);
      return;
    }
    try {
      const result = await api.listUserSkills();
      setAgent(result.agent);
      setSkills(result.skills);
    } catch (e) {
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    void refresh();
  }, [api]);

  const importFolder = async () => {
    if (!api?.chooseSkillFolder || !api.previewUserSkill || !api.importUserSkill) return;
    try {
      const chosen = await api.chooseSkillFolder();
      if (!chosen.path) return;
      const preview = await api.previewUserSkill(chosen.path);
      if (!preview.ok) {
        reportError(reasonMessage(preview.reason, preview.diagnostics), { source: '系统设置' });
        return;
      }
      const packHint = preview.skill.kind === 'pack' && preview.skill.skillCount
        ? `（${preview.skill.skillCount} 个技能）`
        : '';
      const label = preview.skill.kind === 'pack' ? '技能包' : '技能';
      const confirmed = await confirm.ask({
        title: `导入${label}`,
        confirmLabel: '导入',
        children: (
          <>
            <p>{`导入${label}「${preview.skill.name}」${packHint}？`}</p>
            <p>{preview.skill.description}</p>
            {preview.skill.hasScripts ? <p>其中的命令仍要审批。</p> : null}
          </>
        ),
      });
      if (!confirmed) return;
      let result = await api.importUserSkill({ sourceDir: chosen.path });
      if (!result.ok && result.reason === 'exists') {
        const overwrite = await confirm.ask({
          title: '覆盖同名技能',
          confirmLabel: '覆盖',
          danger: true,
          children: <p>{`技能「${result.name ?? preview.skill.name}」已存在，要覆盖吗？`}</p>,
        });
        if (!overwrite) return;
        result = await api.importUserSkill({ sourceDir: chosen.path, overwrite: true });
      }
      if (!result.ok) {
        reportError(reasonMessage(result.reason, result.diagnostics), { source: '系统设置' });
        return;
      }
      await refresh();
    } catch (e) {
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    }
  };

  const uninstall = async (name: string) => {
    if (!api?.uninstallUserSkill) return;
    const confirmed = await confirm.ask({
      title: '卸载技能',
      confirmLabel: '卸载',
      danger: true,
      children: <p>{`卸载技能「${name}」？`}</p>,
    });
    if (!confirmed) return;
    try {
      const result = await api.uninstallUserSkill({ name });
      if (!result.ok) {
        reportError(reasonMessage(result.reason), { source: '系统设置' });
        return;
      }
      await refresh();
    } catch (e) {
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    }
  };

  const openFolder = async () => {
    if (!api?.openUserSkillsDir) return;
    try {
      const result = await api.openUserSkillsDir();
      if (!result.ok) reportError(reasonMessage(result.reason), { source: '系统设置' });
    } catch (e) {
      reportError(e instanceof Error ? e.message : String(e), { source: '系统设置' });
    }
  };

  const loading = !loaded;
  const noLibrary = loaded && !agent;
  const actionsDisabled = loading || noLibrary;

  return (
    <>
      <SettingsPageHeader title="技能" />
      <SettingsSection>
        {loading ? (
          <div className="ui-muted settings-hint">正在加载…</div>
        ) : noLibrary ? (
          <div className="ui-muted settings-hint">未配置用户技能库</div>
        ) : (
          <div className="ui-muted settings-hint">
            仅用于「{agent?.name ?? ''}」，新会话生效。
          </div>
        )}
        <div className="settings-actions">
          <Button onClick={importFolder} disabled={actionsDisabled}>导入文件夹</Button>
          <Button onClick={openFolder} disabled={actionsDisabled}>打开技能文件夹</Button>
        </div>
        {loaded && !noLibrary && skills.length === 0 && (
          <div className="ui-muted settings-hint">还没有安装技能。</div>
        )}
        <div className="settings-skill-list">
          {skills.map((skill) => (
            <div key={skill.name} className="settings-skill-row">
              <div className="settings-skill-main">
                <div className="settings-skill-name">{skill.name}</div>
                <div className="ui-muted settings-skill-desc">{skill.description}</div>
                {skill.hasScripts && (
                  <div className="ui-muted settings-skill-note">其中的命令仍要审批。</div>
                )}
                {skill.warnings.map((warning) => (
                  <div key={warning} className="ui-muted settings-skill-warn">{warning}</div>
                ))}
              </div>
              <Button variant="danger" disabled={actionsDisabled} onClick={() => void uninstall(skill.name)}>
                卸载
              </Button>
            </div>
          ))}
        </div>
      </SettingsSection>
      {confirm.modal}
    </>
  );
}
