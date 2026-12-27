import { useEffect, useMemo, useState, type DragEvent } from 'react';
import {
  Bug, Check, ChevronDown, ChevronRight, ChevronsUpDown, FileText,
  Folder, FolderInput, FolderOpen, FolderPlus, Headphones, HelpCircle,
  LogOut, Mail, MessageSquarePlus, PanelLeftClose, Pencil, RefreshCw,
  Settings, Trash2, X,
} from 'lucide-react';
import {
  assignSessionFolder, createSessionFolder, deleteSessionFolder,
  listSessionFolders, renameSessionFolder,
  type SessionFolderItem, type SessionFoldersSnapshot,
} from '@/lib/api/auth';
import type { AuthUser, SessionSummary } from '@/lib/types';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

const DEFAULT_RECENT_COUNT = 8;

export interface SidebarProps {
  user: AuthUser | null;
  sessions: SessionSummary[];
  currentSessionId: string;
  /** 有未读后台回复的会话：显示小红点。 */
  unreadSessionIds?: string[];
  onSelect: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  onNew: () => void;
  onLogout: () => void;
  onRefresh: () => void;
  onOpenSettings?: () => void;
  onCollapse?: () => void;
  refreshing?: boolean;
  offline?: boolean;
}

function getSessionId(s: SessionSummary): string {
  return String(s.session_id || s.id || '');
}

function formatShortTime(raw?: string): string {
  if (!raw) return '';
  const datePart = raw.slice(0, 10);
  const timePart = raw.slice(11, 16);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (datePart === today && timePart) return timePart;
  return datePart.length === 10 ? datePart.slice(5).replace('-', '/') : raw;
}

function formatFullTime(raw?: string): string {
  if (!raw) return '';
  return raw.slice(0, 19).replace('T', ' ');
}

/** 左侧栏：品牌顶栏、新会话入口、文件夹分类（支持拖拽）、最近活跃（支持展开更多）与底部个人菜单。 */
export function Sidebar({
  user, sessions, currentSessionId, unreadSessionIds = [], onSelect, onDelete, onNew, onLogout, onRefresh,
  onOpenSettings, onCollapse, refreshing = false, offline = false,
}: SidebarProps) {
  const userId = String(user?.user_id || user?.username || '');
  const unreadSet = useMemo(() => new Set(unreadSessionIds), [unreadSessionIds]);
  const [expandedRecent, setExpandedRecent] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string } | null>(null);
  const [pendingDeleteFolder, setPendingDeleteFolder] = useState<SessionFolderItem | null>(null);

  const [folderState, setFolderState] = useState<SessionFoldersSnapshot>({ folders: [], assignments: {} });
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [moveMenuSessionId, setMoveMenuSessionId] = useState<string | null>(null);

  // 拖拽状态
  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
  const [dragOverRecent, setDragOverRecent] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!user || offline) {
      setFolderState({ folders: [], assignments: {} });
      return;
    }
    void listSessionFolders()
      .then((snap) => {
        if (alive) setFolderState(snap);
      })
      .catch(() => {
        // 静默保持空列表，不影响主会话展示
      });
    return () => { alive = false; };
  }, [user, offline, userId]);

  useEffect(() => {
    if (!moveMenuSessionId) return;
    const onClick = () => setMoveMenuSessionId(null);
    window.addEventListener('click', onClick);
    return () => window.removeEventListener('click', onClick);
  }, [moveMenuSessionId]);

  const sortedSessions = useMemo(() => {
    return [...sessions].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }, [sessions]);

  const sessionsByFolder = useMemo(() => {
    const map: Record<string, SessionSummary[]> = {};
    for (const f of folderState.folders) map[f.id] = [];
    for (const s of sortedSessions) {
      const fid = folderState.assignments[getSessionId(s)];
      if (fid && map[fid]) map[fid].push(s);
    }
    return map;
  }, [sortedSessions, folderState]);

  const visibleRecent = expandedRecent ? sortedSessions : sortedSessions.slice(0, DEFAULT_RECENT_COUNT);
  const hasMoreRecent = sortedSessions.length > DEFAULT_RECENT_COUNT;

  const handleCreateFolder = () => {
    const name = newFolderName.trim();
    if (!name) {
      setCreatingFolder(false);
      setNewFolderName('');
      return;
    }
    setNewFolderName('');
    setCreatingFolder(false);
    void createSessionFolder(name)
      .then((created) => {
        if (!created?.id) return;
        setFolderState((prev) => ({
          ...prev,
          folders: [...prev.folders, created],
        }));
        setOpenFolders((prev) => ({ ...prev, [created.id]: true }));
      })
      .catch(() => { /* ignore */ });
  };

  const handleRenameFolder = (folderId: string) => {
    const name = renameValue.trim();
    setRenamingFolderId(null);
    if (!name) return;
    setFolderState((prev) => ({
      ...prev,
      folders: prev.folders.map((f) => (f.id === folderId ? { ...f, name } : f)),
    }));
    void renameSessionFolder(folderId, name)
      .then((updated) => {
        if (!updated?.id) return;
        setFolderState((prev) => ({
          ...prev,
          folders: prev.folders.map((f) => (f.id === folderId ? { ...f, name: updated.name } : f)),
        }));
      })
      .catch(() => {
        void listSessionFolders().then(setFolderState).catch(() => { /* ignore */ });
      });
  };

  const handleDeleteFolder = (folderId: string) => {
    setFolderState((prev) => {
      const nextAssign: Record<string, string> = {};
      for (const [sid, fid] of Object.entries(prev.assignments)) {
        if (fid !== folderId) nextAssign[sid] = fid;
      }
      return {
        folders: prev.folders.filter((f) => f.id !== folderId),
        assignments: nextAssign,
      };
    });
    void deleteSessionFolder(folderId).catch(() => {
      void listSessionFolders().then(setFolderState).catch(() => { /* ignore */ });
    });
  };

  const handleAssignFolder = (sessionId: string, folderId: string | null) => {
    setMoveMenuSessionId(null);
    setFolderState((prev) => {
      const nextAssign = { ...prev.assignments };
      if (folderId) {
        nextAssign[sessionId] = folderId;
        setOpenFolders((o) => ({ ...o, [folderId]: true }));
      } else {
        delete nextAssign[sessionId];
      }
      return { ...prev, assignments: nextAssign };
    });
    void assignSessionFolder(sessionId, folderId).catch(() => {
      void listSessionFolders().then(setFolderState).catch(() => { /* ignore */ });
    });
  };

  const handleDragStart = (e: DragEvent, sessionId: string) => {
    setDraggingSessionId(sessionId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', sessionId);
  };

  const handleDragEnd = () => {
    setDraggingSessionId(null);
    setDragOverFolderId(null);
    setDragOverRecent(false);
  };

  const handleDropOnFolder = (e: DragEvent, folderId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const sid = e.dataTransfer.getData('text/plain') || draggingSessionId;
    setDragOverFolderId(null);
    setDraggingSessionId(null);
    if (sid) handleAssignFolder(sid, folderId);
  };

  const handleDropOnRecent = (e: DragEvent) => {
    e.preventDefault();
    const sid = e.dataTransfer.getData('text/plain') || draggingSessionId;
    setDragOverRecent(false);
    setDraggingSessionId(null);
    if (sid && folderState.assignments[sid]) {
      handleAssignFolder(sid, null);
    }
  };

  const displayName = String(
    user?.nickname || user?.name || user?.username || user?.email || '已登录用户',
  );
  const avatarChar = displayName.trim().slice(0, 1).toUpperCase() || 'U';

  const renderSessionItem = (s: SessionSummary, scopeKey: string, indent = false) => {
    const id = getSessionId(s);
    const active = currentSessionId === id;
    const shortTime = formatShortTime(s.updated_at);
    const currentFolderId = folderState.assignments[id] || null;
    const menuOpen = moveMenuSessionId === `${scopeKey}:${id}`;
    const isDragging = draggingSessionId === id;
    const unread = !active && unreadSet.has(id);
    return (
      <li
        key={`${scopeKey}:${id}`}
        draggable
        onDragStart={(e) => handleDragStart(e, id)}
        onDragEnd={handleDragEnd}
        className={cn(
          'group relative flex items-center cursor-grab active:cursor-grabbing',
          isDragging && 'opacity-45',
        )}
      >
        <button
          type="button"
          onClick={() => onSelect(id)}
          className={cn(
            'relative flex h-8.5 w-full min-w-0 items-center justify-between gap-2 rounded-lg text-left transition-colors',
            indent ? 'pl-5 pr-2.5' : 'px-2.5',
            active
              ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
              : 'text-sidebar-foreground/85 hover:bg-sidebar-accent/70 hover:text-foreground',
          )}
        >
          {active && (
            <span className={cn('absolute top-2 bottom-2 w-[2.5px] rounded-full bg-primary', indent ? 'left-2' : 'left-0')} />
          )}
          <Tip label={s.title || '新会话'}>
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[13px]">{s.title || '新会话'}</span>
              {unread && (
                <span
                  aria-label="有未读的后台回复"
                  className="size-1.5 shrink-0 rounded-full bg-destructive"
                />
              )}
            </span>
          </Tip>
          <Tip label={formatFullTime(s.updated_at)}>
            <span
              className={cn(
                'shrink-0 text-[10px] tabular-nums text-muted-foreground transition-opacity',
                menuOpen ? 'opacity-0' : 'group-hover:opacity-0 group-focus-within:opacity-0',
              )}
            >
              {shortTime}
            </span>
          </Tip>
        </button>

        {/* 悬停操作按钮：移动至文件夹 + 删除 */}
        <div
          className={cn(
            'absolute right-1 flex items-center gap-0.5 transition-opacity',
            menuOpen ? 'opacity-100' : 'opacity-0 focus-within:opacity-100 group-hover:opacity-100',
          )}
        >
          {folderState.folders.length > 0 && (
            <div className="relative">
              <Tip label="移动到文件夹">
                <button
                  type="button"
                  aria-label="移动到文件夹"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMoveMenuSessionId((prev) => (prev === `${scopeKey}:${id}` ? null : `${scopeKey}:${id}`));
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
                >
                  <FolderInput className="size-3.5" />
                </button>
              </Tip>
              {menuOpen && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-0 top-full z-40 mt-1 w-36 rounded-xl border border-border bg-background p-1 shadow-lg"
                >
                  <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground">移动到文件夹</div>
                  {folderState.folders.map((f) => {
                    const selected = currentFolderId === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => handleAssignFolder(id, f.id)}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-sidebar-accent"
                      >
                        <span className="truncate">{f.name}</span>
                        {selected && <Check className="size-3.5 shrink-0 text-primary" />}
                      </button>
                    );
                  })}
                  {currentFolderId && (
                    <>
                      <Separator className="my-1" />
                      <button
                        type="button"
                        onClick={() => handleAssignFolder(id, null)}
                        className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                      >
                        <X className="size-3" />
                        <span>移出文件夹</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          <Tip label="删除会话">
            <button
              type="button"
              aria-label="删除会话"
              onClick={(e) => {
                e.stopPropagation();
                setPendingDelete({ id, title: s.title || '新会话' });
              }}
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
            >
              <Trash2 className="size-3.5" />
            </button>
          </Tip>
        </div>
      </li>
    );
  };

  return (
    <aside className="flex h-full min-h-0 w-full flex-col text-sidebar-foreground">
      {/* 顶栏：固定 h-14，与右侧聊天头部等高；桌面端同时是窗口拖拽区 */}
      <div
        className="flex h-14 shrink-0 items-center justify-between gap-2 px-3"
        data-tauri-drag-region="deep"
      >
        <div className="flex min-w-0 items-center gap-2.5 pl-1">
          <img
            src="/ihub-icon.png"
            alt="iHub"
            className="size-7 shrink-0 rounded-lg object-cover ring-1 ring-border/50"
          />
          <span className="truncate text-sm font-semibold tracking-tight text-foreground">
            iHub 智能助手
          </span>
        </div>
        {onCollapse && (
          <Tip label="收起侧边栏">
            <button
              type="button"
              onClick={onCollapse}
              aria-label="收起侧边栏"
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
            >
              <PanelLeftClose className="size-4" />
            </button>
          </Tip>
        )}
      </div>

      {/* 操作区 */}
      <div className="shrink-0 space-y-2.5 px-3 pt-3 pb-2">
        <button
          type="button"
          onClick={onNew}
          className="flex h-9 w-full items-center gap-2 rounded-lg border border-sidebar-border bg-background/60 px-3 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <MessageSquarePlus className="size-4 text-primary" />
          <span>新会话</span>
        </button>

      </div>

      {/* 主滚动区：文件夹在最上头，下方只有最近活跃（支持展开更多） */}
      <div className="ihub-sessions ihub-scroll-thin flex-1 space-y-4 px-3 pt-1 pb-3">
        {/* 文件夹分类 */}
        <section className="space-y-1">
          <div className="flex items-center justify-between px-1 pb-0.5">
            <span className="text-[11px] font-medium tracking-wide text-muted-foreground">
              文件夹
            </span>
            <Tip label="新建文件夹">
              <button
                type="button"
                onClick={() => {
                  setCreatingFolder(true);
                  setNewFolderName('');
                }}
                aria-label="新建文件夹"
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
              >
                <FolderPlus className="size-3.5" />
              </button>
            </Tip>
          </div>

          {creatingFolder && (
            <div className="flex items-center gap-1 rounded-lg border border-primary/40 bg-background/80 px-2 py-1">
              <Folder className="size-3.5 shrink-0 text-primary" />
              <Input
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreateFolder();
                  if (e.key === 'Escape') {
                    setCreatingFolder(false);
                    setNewFolderName('');
                  }
                }}
                onBlur={handleCreateFolder}
                placeholder="输入文件夹名称"
                maxLength={24}
                className="h-6 min-w-0 flex-1 border-0 bg-transparent px-1 py-0 text-xs shadow-none focus-visible:ring-0"
              />
            </div>
          )}

          {folderState.folders.length === 0 && !creatingFolder ? (
            <button
              type="button"
              onClick={() => {
                setCreatingFolder(true);
                setNewFolderName('');
              }}
              className="flex w-full items-center gap-2 rounded-lg border border-dashed border-sidebar-border px-2.5 py-2 text-[11px] text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground"
            >
              <FolderPlus className="size-3.5" />
              <span>创建文件夹，拖拽会话归类</span>
            </button>
          ) : (
            <div className="space-y-0.5">
              {folderState.folders.map((folder) => {
                const isOpen = openFolders[folder.id] ?? true;
                const items = sessionsByFolder[folder.id] || [];
                const isRenaming = renamingFolderId === folder.id;
                const isDropTarget = dragOverFolderId === folder.id;
                return (
                  <div
                    key={folder.id}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverFolderId !== folder.id) setDragOverFolderId(folder.id);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                        setDragOverFolderId((prev) => (prev === folder.id ? null : prev));
                      }
                    }}
                    onDrop={(e) => handleDropOnFolder(e, folder.id)}
                    className={cn(
                      'space-y-0.5 rounded-lg transition-colors',
                      isDropTarget && 'bg-primary/10 ring-1 ring-primary/50',
                    )}
                  >
                    <div className="group flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-sidebar-accent/70">
                      <button
                        type="button"
                        onClick={() => setOpenFolders((prev) => ({ ...prev, [folder.id]: !isOpen }))}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        {isOpen ? (
                          <FolderOpen className="size-3.5 shrink-0 text-primary" />
                        ) : (
                          <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        {isRenaming ? (
                          <Input
                            autoFocus
                            value={renameValue}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleRenameFolder(folder.id);
                              if (e.key === 'Escape') setRenamingFolderId(null);
                            }}
                            onBlur={() => handleRenameFolder(folder.id)}
                            maxLength={24}
                            className="h-6 min-w-0 flex-1 rounded border-0 bg-background px-1 py-0 text-xs shadow-none ring-1 ring-primary/50 focus-visible:ring-0"
                          />
                        ) : (
                          <span className="truncate text-[12px] font-medium text-foreground">
                            {folder.name}
                          </span>
                        )}
                        {!isRenaming && (
                          <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground group-hover:hidden">
                            {items.length}
                          </span>
                        )}
                      </button>
                      {!isRenaming && (
                        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                          <Tip label="重命名">
                            <button
                              type="button"
                              aria-label="重命名文件夹"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRenameValue(folder.name);
                                setRenamingFolderId(folder.id);
                              }}
                              className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background/80 hover:text-foreground"
                            >
                              <Pencil className="size-3" />
                            </button>
                          </Tip>
                          <Tip label="删除文件夹">
                            <button
                              type="button"
                              aria-label="删除文件夹"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPendingDeleteFolder(folder);
                              }}
                              className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                            >
                              <Trash2 className="size-3" />
                            </button>
                          </Tip>
                        </div>
                      )}
                    </div>
                    {isOpen && (
                      items.length > 0 ? (
                        <ul className="space-y-0.5 pb-1">
                          {items.map((s) => renderSessionItem(s, `fld_${folder.id}`, true))}
                        </ul>
                      ) : (
                        <div className="pl-7 py-1 text-[11px] text-muted-foreground/80">
                          {isDropTarget ? '松开以移入文件夹' : '拖拽会话到此处'}
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 最近活跃（可展开更多；拖回此区域可移出文件夹） */}
        <section
          onDragOver={(e) => {
            if (!draggingSessionId || !folderState.assignments[draggingSessionId]) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (!dragOverRecent) setDragOverRecent(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverRecent(false);
          }}
          onDrop={handleDropOnRecent}
          className={cn(
            'space-y-0.5 rounded-lg transition-colors',
            dragOverRecent && 'bg-muted/60 ring-1 ring-border',
          )}
        >
          <div className="flex items-center justify-between px-1 pb-1">
            <span className="text-[11px] font-medium tracking-wide text-muted-foreground">
              最近活跃
            </span>
            <Tip label="刷新会话">
              <span className="inline-flex">
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={refreshing}
                  aria-label="刷新会话"
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
                </button>
              </span>
            </Tip>
          </div>
          {sortedSessions.length === 0 ? (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">暂无活跃会话</div>
          ) : (
            <ul className="space-y-0.5">
              {visibleRecent.map((s) => renderSessionItem(s, 'recent'))}
            </ul>
          )}
          {hasMoreRecent && (
            <button
              type="button"
              onClick={() => setExpandedRecent((v) => !v)}
              className="mt-1 flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-muted-foreground transition-colors hover:bg-sidebar-accent/70 hover:text-foreground"
            >
              <ChevronDown className={cn('size-3.5 transition-transform', expandedRecent && 'rotate-180')} />
              <span>
                {expandedRecent ? '收起历史' : `展开更多（${sortedSessions.length - DEFAULT_RECENT_COUNT}）`}
              </span>
            </button>
          )}
        </section>
      </div>

      {/* 底部个人账户入口 + 悬浮菜单 */}
      <div className="group relative mt-auto shrink-0 border-t border-sidebar-border px-3 py-2.5">
        <div className="pointer-events-none absolute right-3 bottom-full left-3 z-30 pb-2 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
          <div className="rounded-2xl border border-border/80 bg-background p-2 shadow-xl shadow-slate-900/15">
            <div className="px-2 pt-1.5 pb-2">
              <div className="flex items-center justify-between gap-2">
                <Tip label={displayName}>
                  <div className="truncate text-[13px] font-semibold text-foreground">
                    {displayName}
                  </div>
                </Tip>
              </div>
            </div>
            <Separator className="my-1" />
            <button
              type="button"
              onClick={() => onOpenSettings?.()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-sidebar-accent"
            >
              <Settings className="size-3.5" />
              <span>设置</span>
            </button>
            <div className="group/help relative">
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-sidebar-accent"
              >
                <Headphones className="size-3.5" />
                <span>反馈与帮助</span>
                <ChevronRight className="ml-auto size-3.5" />
              </button>
              <div className="pointer-events-none absolute bottom-0 left-full z-40 pl-2 opacity-0 transition-opacity group-focus-within/help:pointer-events-auto group-focus-within/help:opacity-100 group-hover/help:pointer-events-auto group-hover/help:opacity-100">
                <div className="w-40 rounded-xl border border-border bg-background p-1.5 shadow-lg">
                  <Tip label="功能开发中">
                    <span className="flex w-full">
                      <button type="button" disabled className="flex w-full cursor-not-allowed items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-muted-foreground opacity-60">
                        <Bug className="size-3.5" />
                        <span>问题反馈</span>
                      </button>
                    </span>
                  </Tip>
                  <Tip label="功能开发中">
                    <span className="flex w-full">
                      <button type="button" disabled className="flex w-full cursor-not-allowed items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-muted-foreground opacity-60">
                        <HelpCircle className="size-3.5" />
                        <span>用户指南</span>
                      </button>
                    </span>
                  </Tip>
                  <Tip label="发送邮件至 contact@example.com">
                    <a
                      href="mailto:contact@example.com"
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-sidebar-accent"
                    >
                      <Mail className="size-3.5" />
                      <span>联系我们</span>
                    </a>
                  </Tip>
                  <Tip label="功能开发中">
                    <span className="flex w-full">
                      <button type="button" disabled className="flex w-full cursor-not-allowed items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-muted-foreground opacity-60">
                        <FileText className="size-3.5" />
                        <span>了解更多</span>
                      </button>
                    </span>
                  </Tip>
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void onLogout()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
            >
              <LogOut className="size-3.5" />
              <span>退出登录</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          className="flex w-full items-center justify-between gap-2.5 rounded-xl px-2 py-2 text-left transition-colors group-hover:bg-sidebar-accent hover:bg-sidebar-accent"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary ring-1 ring-primary/20">
              {avatarChar}
            </div>
            <div className="min-w-0">
              <div className="truncate text-[13px] font-medium text-foreground">{displayName}</div>
            </div>
          </div>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </div>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title="删除会话"
        description={pendingDelete ? `确定删除「${pendingDelete.title}」吗？删除后无法恢复。` : undefined}
        confirmText="删除"
        cancelText="取消"
        destructive
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete) onDelete(pendingDelete.id);
          setPendingDelete(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDeleteFolder)}
        title="删除文件夹"
        description={pendingDeleteFolder ? `确定删除文件夹「${pendingDeleteFolder.name}」吗？文件夹内的会话不会被删除，仍可在最近活跃中找到。` : undefined}
        confirmText="删除文件夹"
        cancelText="取消"
        destructive
        onCancel={() => setPendingDeleteFolder(null)}
        onConfirm={() => {
          if (pendingDeleteFolder) handleDeleteFolder(pendingDeleteFolder.id);
          setPendingDeleteFolder(null);
        }}
      />
    </aside>
  );
}

export default Sidebar;
