import { useEffect, useRef, useState } from 'react';
import { ArrowDown, Check, Edit3, MessageSquare, PanelRightClose, Send, Users, X } from 'lucide-react';
import { formatMediaTime } from '../lib/api';
import type { ChatMessage } from '../types';

interface ChatPanelProps {
  messages: ChatMessage[];
  viewerCount: number;
  nickname: string;
  onNicknameChange: (name: string) => void;
  onSend: (text: string, danmaku: boolean) => void;
  onCollapse?: () => void;
  compact?: boolean;
}

export function ChatPanel({
  messages,
  viewerCount,
  nickname,
  onNicknameChange,
  onSend,
  onCollapse,
  compact = false,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [asDanmaku, setAsDanmaku] = useState(true);
  const [editingName, setEditingName] = useState(false);
  const [nameInput, setNameInput] = useState(nickname);
  const [unreadCount, setUnreadCount] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const lastMessageCountRef = useRef(messages.length);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distanceToBottom < 72;
    isNearBottomRef.current = near;
    if (near && unreadCount > 0) {
      setUnreadCount(0);
    }
  };

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    isNearBottomRef.current = true;
    setUnreadCount(0);
  };

  // Smart auto-scroll: follow new messages ONLY when the user is already near the bottom;
  // if reading earlier history, show a floating "new messages" pill instead of yanking scroll.
  useEffect(() => {
    const el = listRef.current;
    const prevCount = lastMessageCountRef.current;
    lastMessageCountRef.current = messages.length;
    if (!el || messages.length <= prevCount) return;

    const added = messages.length - prevCount;
    if (isNearBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: prevCount === 0 ? 'instant' : 'smooth' });
    } else {
      setUnreadCount((c) => c + added);
    }
  }, [messages.length]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    onSend(draft, asDanmaku);
    setDraft('');
    // When user sends a message themselves, bring them back to bottom
    requestAnimationFrame(() => scrollToBottom('smooth'));
  };

  const commitNickname = () => {
    if (nameInput.trim()) {
      onNicknameChange(nameInput.trim());
    }
    setEditingName(false);
  };

  return (
    <div
      className={`flex flex-col overflow-hidden bg-zinc-900/80 ${
        compact
          ? 'h-full'
          : 'h-[420px] rounded-2xl border border-zinc-800 sm:h-[480px] lg:h-full'
      }`}
    >
      {/* Compact Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800 px-3.5 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <h3 className="truncate text-sm font-semibold text-white">观影聊天室</h3>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
            <Users className="h-3 w-3" />
            {viewerCount}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!editingName && (
            <button
              onClick={() => {
                setNameInput(nickname);
                setEditingName(true);
              }}
              title={`当前昵称：${nickname}（点击修改）`}
              className="flex max-w-[120px] items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-white cursor-pointer"
            >
              <span className="truncate">{nickname}</span>
              <Edit3 className="h-3 w-3 shrink-0 text-zinc-500" />
            </button>
          )}

          {onCollapse && (
            <button
              onClick={onCollapse}
              title="收起聊天室"
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:border-zinc-700 hover:text-white cursor-pointer"
            >
              <PanelRightClose className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Inline Nickname Editor (shown only while editing) */}
      {editingName && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs">
          <input
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitNickname();
              } else if (e.key === 'Escape') {
                setEditingName(false);
              }
            }}
            autoFocus
            maxLength={20}
            className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-white focus:border-indigo-500 focus:outline-none"
            placeholder="输入你的昵称"
          />
          <button
            onClick={commitNickname}
            title="保存昵称"
            className="flex h-6 w-6 items-center justify-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-500 cursor-pointer"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => setEditingName(false)}
            title="取消"
            className="flex h-6 w-6 items-center justify-center rounded-lg bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Message List */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={listRef}
          onScroll={handleScroll}
          className="thin-scrollbar h-full space-y-2 overflow-y-auto px-3 py-3 text-sm"
        >
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center py-10 text-center text-xs text-zinc-500">
              <MessageSquare className="mb-2 h-6 w-6 text-zinc-700" />
              还没有消息，发一条弹幕和大家一起看吧！
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className="rounded-xl border border-zinc-800/60 bg-zinc-950/60 px-3 py-2"
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate font-semibold text-indigo-300">{m.nickname}</span>
                    {typeof m.mediaTimeSec === 'number' && (
                      <span className="shrink-0 rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                        @{formatMediaTime(m.mediaTimeSec)}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 text-[10px] text-zinc-500">
                    {new Date(m.timestamp).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
                <p className="mt-0.5 break-words text-xs leading-relaxed text-zinc-200">{m.text}</p>
              </div>
            ))
          )}
        </div>

        {/* Floating Unread Pill when scrolled up */}
        {unreadCount > 0 && (
          <button
            onClick={() => scrollToBottom('smooth')}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1 rounded-full bg-indigo-600/95 px-3 py-1 text-[11px] font-medium text-white shadow-lg backdrop-blur hover:bg-indigo-500 cursor-pointer"
          >
            <ArrowDown className="h-3 w-3" />
            {unreadCount} 条新消息
          </button>
        )}
      </div>

      {/* Compact Input Bar */}
      <form onSubmit={handleSubmit} className="shrink-0 border-t border-zinc-800 bg-zinc-950/50 p-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAsDanmaku((v) => !v)}
            title={asDanmaku ? '当前：同时作为屏幕弹幕发送（点击切换为仅聊天）' : '当前：仅发送到聊天室（点击开启屏幕弹幕）'}
            className={`flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors cursor-pointer ${
              asDanmaku
                ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300'
                : 'border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-300'
            }`}
          >
            弹
          </button>
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={200}
            placeholder={asDanmaku ? '发一条弹幕一起看...' : '仅发送聊天消息...'}
            className="min-w-0 flex-1 rounded-lg border border-zinc-700/80 bg-zinc-950 px-3 py-1.5 text-xs text-white placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!draft.trim()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
      </form>
    </div>
  );
}
