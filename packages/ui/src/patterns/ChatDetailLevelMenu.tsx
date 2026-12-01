import { SelectMenu } from '../primitives/SelectMenu.js';
import { CHAT_DETAIL_LEVELS, chatDetailLevelLabel, isChatDetailLevel, type ChatDetailLevel } from './chat-detail-level.js';

/**
 * 聊天区头部的详略档入口。
 *
 * 详细程度本来就是一条全局设置（设置 → 智能体与运行 → 聊天信息详细程度）；这里只是把
 * 同一个开关放到用户正在看对话的地方，写回的仍是那一份设置，会话里不再另存一份。
 * 极简档下用户看不到已完成的工具卡，没有这个入口就只能去设置里猜着改。
 */
export function ChatDetailLevelMenu({
  value,
  onChange,
}: {
  value: ChatDetailLevel;
  onChange(level: ChatDetailLevel): void;
}) {
  return (
    <SelectMenu
      data-testid="chat-detail-level-menu"
      aria-label="聊天信息详细程度"
      value={value}
      options={CHAT_DETAIL_LEVELS.map((level) => ({ value: level, label: chatDetailLevelLabel(level) }))}
      onChange={(next) => {
        if (isChatDetailLevel(next)) onChange(next);
      }}
    />
  );
}
