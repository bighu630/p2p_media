import { useEffect, useRef, useState } from 'react';
import { Send, Users } from 'lucide-react';
import { formatMediaTime } from '../lib/api';
import type { ChatMessage } from '../types';

interface ChatPanelProps {
  messages: ChatMessage[];
  viewerCount: number;
  nickname: string;
  onNicknameChange: (name: string) => void;
  onSend: (text: string, danmaku: boolean) => void;
}

export function ChatPanel({
  messages,
  viewerCount,
  nickname,
  onNicknameChange,
  onSend,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [asDanmaku, setAsDanmaku] = useState(true);
  const [editingName, setEditingName] = useState(false);
  const [nameInput, setNameInput] = useState(nickname);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastMessageCount = useRef(messages.length);

  // Scroll ONLY the message list itself. scrollIntoView() would also scroll the
  // page, yanking the viewport (and focus) away while the user is typing.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (messages.length <= lastMessageCount.current) {
      lastMessageCount.current = messages.length;
      return;
    }
    lastMessageCount.current = messages.length;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages.length]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    onSend(draft, asDanmaku);
    setDraft('');
  };

  return (
    <div className="flex h-[560px] flex-col rounded-2xl border border-zinc-800 bg-zinc-900/70 lg:h-full lg:min-h-[560px]">
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-white">观影聊天室</h3>
          <p className="text-[11px] text-zinc-400">Cloudflare Durable Objects 实时同步</p>
        </div>
        <span className="flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1 text-xs font-medium text-emerald-300">
          <Users className="h-3.5 w-3.5" />
          {viewerCount} 在线
        </span>
      </div>

      {/* Nickname Bar */}
      <div className="flex items-center justify-between border-b border-zinc-800/70 bg-zinc-950/40 px-4 py-2 text-xs">
        {editingName ? (
          <div className="flex w-full items-center gap-2">
            <input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              maxLength={20}
              className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-white focus:border-indigo-500 focus:outline-none"
              placeholder="输入你的昵称"
            />
            <button
              onClick={() => {
                onNicknameChange(nameInput);
                setEditingName(false);
              }}
              className="rounded bg-indigo-600 px-2.5 py-1 text-white hover:bg-indigo-500 cursor-pointer"
            >
              确认
            </button>
          </div>
        ) : (
          <>
            <span className="text-zinc-400">
              当前昵称：<span className="font-medium text-zinc-200">{nickname}</span>
            </span>
            <button
              onClick={() => {
                setNameInput(nickname);
                setEditingName(true);
              }}
              className="text-indigo-400 hover:text-indigo-300 cursor-pointer"
            >
              修改
            </button>
          </>
        )}
      </div>

      {/* Messages (strictly append-only at bottom, never sorted by media time) */}
      <div ref={listRef} className="flex-1 space-y-2.5 overflow-y-auto p-4 text-sm">
        {messages.length === 0 ? (
          <div className="py-12 text-center text-xs text-zinc-500">
            还没有消息，发一条弹幕和大家一起看电影吧！
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className="rounded-xl bg-zinc-950/60 px-3 py-2 border border-zinc-800/60">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="truncate font-semibold text-indigo-300">{m.nickname}</span>
                  {typeof m.mediaTimeSec === 'number' && (
                    <span className="shrink-0 rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                      @{formatMediaTime(m.mediaTimeSec)}
                    </span>
                  )}
                </div>
                <span className="shrink-0 text-zinc-500">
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

      {/* Input */}
      <form onSubmit={handleSubmit} className="border-t border-zinc-800 p-3 space-y-2">
        <div className="flex items-center gap-2">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={200}
            placeholder="发送观影讨论或弹幕..."
            className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="submit"
            className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 transition-colors cursor-pointer"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
        <label className="flex items-center gap-1.5 text-[11px] text-zinc-400 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={asDanmaku}
            onChange={(e) => setAsDanmaku(e.target.checked)}
            className="rounded border-zinc-700 bg-zinc-950 accent-indigo-500"
          />
          同时作为屏幕弹幕飘过（自动打上当前画面时间标签）
        </label>
      </form>
    </div>
  );
}
