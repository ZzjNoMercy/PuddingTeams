"use client";

import Link from "next/link";
import { useMemo, useState, useSyncExternalStore } from "react";
import { ArchiveIcon, ChevronDownIcon, CopyIcon, FolderOpenIcon, MessageCirclePlusIcon, MoreHorizontalIcon, PencilIcon, PinIcon, PinOffIcon, PlusIcon, SearchIcon, Settings2Icon, Trash2Icon, UsersRoundIcon, XIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { deleteRoomSession, getRoom, renameRoomSession, RoomDeleteConflictError, updateRoom } from "@/lib/api";
import { sessionShareLink } from "@/lib/session-link";
import { groupChatNavigation, navigationTitle, type ChatNavigationGroup, type ChatNavigationView, type NewChatTarget } from "@/lib/chat-navigation";
import type { ChatNavigationState } from "@/hooks/useChatNavigation";
import { homePortalContainer } from "@/lib/home-portal";
import { compactTime } from "@/lib/time";
import type { ChatNavigationItem, RoomSummary } from "@/lib/types";
import { ManagerAvatar, MemberStack, WorkerAvatar } from "./worker-avatar";
import styles from "./session-list.module.css";

const VIEW_KEY = "puddingteams:chat-navigation-view";
let memoryView: ChatNavigationView = "agent";
function storedView(): ChatNavigationView { try { const stored = window.localStorage.getItem(VIEW_KEY); return stored === "agent" || stored === "project" ? stored : memoryView; } catch { return memoryView; } }
function subscribeView(listener: () => void) {
 window.addEventListener("storage", listener); window.addEventListener(VIEW_KEY, listener);
 return () => { window.removeEventListener("storage", listener); window.removeEventListener(VIEW_KEY, listener); };
}
function avatar(agentId: string, size: number) { return agentId === "manager" ? <ManagerAvatar size={size} /> : <WorkerAvatar name={agentId} size={size} />; }

export function SessionList({ rooms, selectedId, selectedSessionId, onSelectSession, onNew, onDelete, onRoomUpdated, loadError, listReady = true, onRetryLoad, open = true, onClose, navigation, archiveHref }: {
 navigation: ChatNavigationState; archiveHref: string;
 rooms: RoomSummary[]; selectedId: string | null; selectedSessionId: string | null;
 onSelectSession: (item: ChatNavigationItem) => void; onNew: (target?: NewChatTarget) => void;
 onDelete: (id: string, options?: { abortActive?: boolean }) => Promise<boolean>; onRoomUpdated: (room: RoomSummary) => void;
 loadError?: string | null; listReady?: boolean; onRetryLoad?: () => void; open?: boolean; onClose?: () => void;
}) {
 const view = useSyncExternalStore(subscribeView, storedView, () => "agent" as ChatNavigationView);
 const [query, setQuery] = useState("");
 const [collapsed, setCollapsed] = useState<Set<string>>(new Set()), [expanded, setExpanded] = useState<Set<string>>(new Set());
 const [pendingDelete, setPendingDelete] = useState<{ room: RoomSummary; session?: ChatNavigationItem; activeTurnCount?: number; unknownBlocked?: string } | null>(null), [deleting, setDeleting] = useState(false);
 const [renaming, setRenaming] = useState<ChatNavigationItem | null>(null), [renamingRoom, setRenamingRoom] = useState<RoomSummary | null>(null), [renameValue, setRenameValue] = useState(""), [savingName, setSavingName] = useState(false);
 const groups = useMemo(() => groupChatNavigation(navigation.items, view, query, false), [navigation.items, view, query]);
 const archivedCount = navigation.items.filter(item => item.archived).length;
 const error = loadError || navigation.error;
 const toggle = (setter: typeof setCollapsed, id: string) => setter(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });
 const chooseView = (next: ChatNavigationView) => {
  memoryView = next;
  try { window.localStorage.setItem(VIEW_KEY, next); } catch { /* Keep the in-memory preference. */ }
  window.dispatchEvent(new Event(VIEW_KEY));
  const selectedGroup = groupChatNavigation(navigation.items, next, query, false).find(group => group.items.some(item => item.sessionId === selectedSessionId));
  if (selectedGroup) {
   setCollapsed(previous => { const copy = new Set(previous); copy.delete(selectedGroup.id); return copy; });
   if (selectedGroup.items.findIndex(item => item.sessionId === selectedSessionId) >= 5) setExpanded(previous => new Set(previous).add(selectedGroup.id));
  }
 };
 const newInGroup = (group: ChatNavigationGroup) => onNew(group.roomId ? { roomId: group.roomId } : group.agentId ? { agentId: group.agentId } : { workspaceId: group.workspaceId });
 const change = (item: ChatNavigationItem, patch: { pinned?: boolean; archived?: boolean }) => void navigation.change(item, patch);
 const renderItem = (item: ChatNavigationItem) => {
  const title = navigationTitle(item), selected = selectedId === item.roomId && selectedSessionId === item.sessionId;
  const room = rooms.find(current => current.id === item.roomId);
  const unread = item.hasUnreadActivity || Boolean(room?.hasUnreadActivity && room.activitySessionId === item.sessionId);
  const isGroup = item.roomType === "group";
  const resolvedRoomName = item.roomName?.trim() || room?.name?.trim() || "群聊";
  const groupMembers = isGroup ? [{ name: "manager" }, ...(room?.members ?? [])] : [];
  const canDeleteSingleGroupSession = Boolean(isGroup && room && (room.roomSessions?.length ?? 0) > 1);
  return <div key={item.sessionId} className={styles.row} data-selected={selected} data-session-id={item.sessionId}>
   <button type="button" className={styles.select} aria-current={selected ? "page" : undefined} aria-label={`打开聊天：${title}，${isGroup ? resolvedRoomName : item.agentName}，${item.workspaceName}`} onClick={() => { onSelectSession(item); onClose?.(); }}>
    {view === "project" ? (isGroup ? <MemberStack members={groupMembers} size={22} /> : avatar(item.ownerAgentId, 22)) : null}
    <span className={styles.copy}>
     <span className={styles.title}><span className={styles.titleText}>{title}</span>{item.pinned ? <PinIcon className={styles.pin} aria-label="已置顶" /> : null}{unread ? <i className={styles.unread} aria-label="有未读进展" /> : null}</span>
     <span className={styles.meta} title={item.cwdSnapshot}>{view === "agent" ? item.workspaceName : (isGroup ? resolvedRoomName : item.agentName)}{item.sourceSnapshotId ? " · 快照分支" : ""}{item.modifiedAt ? ` · ${compactTime(item.modifiedAt)}` : ""}</span>
    </span>
   </button>
   <div className={styles.actions}>
    <button type="button" className={styles.icon} disabled={navigation.busyId !== null} title={item.pinned ? "取消置顶" : "置顶聊天"} aria-label={`${item.pinned ? "取消置顶" : "置顶"}：${title}`} onClick={() => change(item, { pinned: !item.pinned })}>{item.pinned ? <PinOffIcon /> : <PinIcon />}</button>
    <button type="button" className={styles.icon} disabled={navigation.busyId !== null} title="归档聊天" aria-label={`归档：${title}`} onClick={() => change(item, { archived: true })}><ArchiveIcon /></button>
    <DropdownMenu modal={false}><DropdownMenuTrigger asChild><button type="button" className={styles.icon} title="更多操作" aria-label={`更多操作：${title}`}><MoreHorizontalIcon /></button></DropdownMenuTrigger>
     <DropdownMenuContent className="home-menu min-w-44" align="end" container={homePortalContainer()}>
      <DropdownMenuItem disabled={navigation.busyId !== null} onSelect={() => change(item, { pinned: !item.pinned })}>{item.pinned ? <PinOffIcon /> : <PinIcon />}{item.pinned ? "取消置顶" : "置顶聊天"}</DropdownMenuItem>
      <DropdownMenuItem disabled={!item.contextActive} title={!item.contextActive ? "打开此项目的聊天后可重命名" : undefined} onSelect={() => { setRenamingRoom(null); setRenaming(item); setRenameValue(title); }}><PencilIcon />重命名聊天</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => {
       const link = sessionShareLink(item.roomId, item.sessionId);
       void navigator.clipboard.writeText(link).then(
        () => toast.success("链接已复制；粘贴给同项目的 Manager 或 Worker，它就能用 session_read 回读这段对话"),
        () => toast.error("无法复制链接"),
       );
      }}><CopyIcon />复制链接</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => change(item, { archived: true })} disabled={navigation.busyId !== null}><ArchiveIcon />归档聊天</DropdownMenuItem>
      {canDeleteSingleGroupSession && room ? <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" disabled={deleting} onSelect={() => setPendingDelete({ room, session: item })}><Trash2Icon />删除此聊天…</DropdownMenuItem></> : null}
      {room && !room.pinned ? <>{!canDeleteSingleGroupSession ? <DropdownMenuSeparator /> : null}<DropdownMenuItem variant="destructive" disabled={deleting} onSelect={() => setPendingDelete({ room })}><Trash2Icon />{isGroup ? "删除群聊…" : "删除所在对话窗口…"}</DropdownMenuItem></> : null}
     </DropdownMenuContent>
    </DropdownMenu>
   </div>
  </div>;
 };
 return <aside className={`home-rooms-panel ${styles.panel}`} data-open={open ? "true" : "false"} data-app-sidebar="rooms" data-app-sidebar-shell>
  <div className="home-room-toolbar">
   <label className="home-room-search"><SearchIcon /><input aria-label="搜索聊天" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索聊天" /></label>
   <button type="button" onClick={() => onNew()} aria-label="发起对话" title="发起对话" className="home-new-room"><PlusIcon /></button>
   <button type="button" onClick={onClose} aria-label="关闭对话列表" className="home-close-rooms md:hidden"><XIcon /></button>
  </div>
  <div className={styles.viewbar}>
   <div className={styles.views} role="group" aria-label="聊天列表视图"><button type="button" className={styles.view} aria-pressed={view === "agent"} onClick={() => chooseView("agent")}><UsersRoundIcon />Agent</button><button type="button" className={styles.view} aria-pressed={view === "project"} onClick={() => chooseView("project")}><FolderOpenIcon />项目</button></div>
   <Link href={archiveHref} className={styles.archiveToggle} aria-label="查看已归档聊天" title="已归档聊天"><ArchiveIcon />{archivedCount ? <span>{archivedCount}</span> : null}</Link>
  </div>
  <div className="home-room-scroll">
   {error ? <div className="home-room-load-error" role="alert"><span>对话列表暂时无法更新：{error}</span><button type="button" onClick={() => { onRetryLoad?.(); void navigation.refresh(); }}>重试</button></div> : null}
   {groups.map(group => {
    const groupRoom = group.roomId ? rooms.find(current => current.id === group.roomId) : undefined;
    const groupMembers = group.roomId ? [{ name: "manager" }, ...(groupRoom?.members ?? [])] : [];
    const groupDisplayName = group.roomId ? (groupRoom?.name?.trim() || group.name) : group.name;
    const isOpen = Boolean(query.trim()) || !collapsed.has(group.id), showAll = Boolean(query.trim()) || expanded.has(group.id);
    return <section key={group.id} className={styles.group} aria-label={`${groupDisplayName}分组`}>
     <div className={styles.header}>
      <button type="button" className={styles.groupToggle} title={group.roomId ? `${groupDisplayName}（${groupMembers.length}位成员）` : group.detail} aria-expanded={isOpen} onClick={() => toggle(setCollapsed, group.id)}>
       <ChevronDownIcon className={styles.chevron} />
       {group.roomId ? <MemberStack members={groupMembers} size={24} /> : group.agentId ? avatar(group.agentId, 24) : <FolderOpenIcon className={styles.folder} />}
       <span className={styles.groupName}>{groupDisplayName}</span>
       <span className={styles.count}>{group.items.length}</span>
      </button>
      <div className={styles.actions}>
       <DropdownMenu><DropdownMenuTrigger asChild><button type="button" className={styles.icon} aria-label={`${groupDisplayName}更多操作`} title="更多操作"><MoreHorizontalIcon /></button></DropdownMenuTrigger><DropdownMenuContent className="home-menu min-w-44" align="end" container={homePortalContainer()}>
        <DropdownMenuItem disabled={group.agentEnabled === false} onSelect={() => newInGroup(group)}><MessageCirclePlusIcon />新建聊天</DropdownMenuItem>
        {group.roomId && groupRoom ? (
         <>
          <DropdownMenuItem onSelect={() => { setRenaming(null); setRenamingRoom(groupRoom); setRenameValue(groupRoom.name || ""); }}><PencilIcon />重命名群聊…</DropdownMenuItem>
          {!groupRoom.pinned ? <DropdownMenuItem variant="destructive" disabled={deleting} onSelect={() => setPendingDelete({ room: groupRoom })}><Trash2Icon />删除群聊…</DropdownMenuItem> : null}
         </>
        ) : group.agentId ? (
         <DropdownMenuItem asChild><Link href={`/agents/config?name=${encodeURIComponent(group.agentId)}`}><Settings2Icon />智能体设置</Link></DropdownMenuItem>
        ) : (
         <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(group.detail).then(() => toast.success("文件夹路径已复制"), () => toast.error("无法复制文件夹路径"))}><CopyIcon />复制文件夹路径</DropdownMenuItem>
        )}
        <DropdownMenuSeparator /><DropdownMenuItem onSelect={() => toggle(setCollapsed, group.id)}><ChevronDownIcon />{isOpen ? "折叠分组" : "展开分组"}</DropdownMenuItem>
       </DropdownMenuContent></DropdownMenu>
       <button type="button" className={styles.icon} disabled={group.agentEnabled === false} aria-label={`在${groupDisplayName}新建聊天`} title="新建聊天" onClick={() => newInGroup(group)}><MessageCirclePlusIcon /></button>
      </div>
     </div>
     {isOpen ? <div className={styles.list}>{(showAll ? group.items : group.items.slice(0, 5)).map(renderItem)}{group.items.length > 5 ? <button type="button" className={styles.more} onClick={() => toggle(setExpanded, group.id)}>{showAll ? "收起显示" : `展开显示其余 ${group.items.length - 5} 个聊天`}<ChevronDownIcon /></button> : null}</div> : null}
    </section>;
   })}
   {!groups.length && !error ? <p className={styles.empty} role={!listReady || !navigation.ready ? "status" : undefined}>{!listReady || !navigation.ready ? "正在加载对话…" : query ? "没有匹配的聊天" : "暂无聊天，点击 + 发起对话"}</p> : null}
  </div>
  <Dialog open={renaming !== null || renamingRoom !== null} onOpenChange={next => { if (!next && !savingName) { setRenaming(null); setRenamingRoom(null); } }}><DialogContent><DialogHeader><DialogTitle>{renamingRoom ? "重命名群聊" : "重命名聊天"}</DialogTitle><DialogDescription>{renamingRoom ? "修改群聊名称。" : "修改当前聊天的显示名称。"}</DialogDescription></DialogHeader>
   <form onSubmit={event => {
    event.preventDefault(); if ((!renaming && !renamingRoom) || !renameValue.trim() || savingName) return;
    setSavingName(true);
    const task = renamingRoom
     ? updateRoom(renamingRoom.id, { name: renameValue.trim() }).then(async (updated) => { setRenamingRoom(null); await navigation.refresh(); onRoomUpdated(updated); })
     : renameRoomSession(renaming!.roomId, renaming!.sessionId, renameValue.trim()).then(async () => { const roomId = renaming!.roomId; setRenaming(null); await navigation.refresh(); onRoomUpdated(await getRoom(roomId)); });
    void task.catch(caught => toast.error(caught instanceof Error ? caught.message : String(caught))).finally(() => setSavingName(false));
   }}><Input autoFocus aria-label={renamingRoom ? "群聊名称" : "聊天名称"} value={renameValue} maxLength={60} onChange={event => setRenameValue(event.target.value)} /><DialogFooter className="mt-4"><Button type="button" variant="ghost" disabled={savingName} onClick={() => { setRenaming(null); setRenamingRoom(null); }}>取消</Button><Button type="submit" disabled={!renameValue.trim() || savingName}>{savingName ? "保存中…" : "保存"}</Button></DialogFooter></form>
  </DialogContent></Dialog>
  <Dialog open={pendingDelete !== null} onOpenChange={next => { if (!next && !deleting) setPendingDelete(null); }}><DialogContent><DialogHeader><DialogTitle>{pendingDelete?.session ? "删除聊天" : pendingDelete?.room.type === "group" ? "删除群聊" : "删除对话窗口"}</DialogTitle><DialogDescription>{(() => {
    if (!pendingDelete) return "";
    if (pendingDelete.session) {
     if (pendingDelete.unknownBlocked) {
      return `无法删除聊天「${navigationTitle(pendingDelete.session)}」：${pendingDelete.unknownBlocked}。请先进入会话点击「确认无运行」完成对账后再删除。`;
     }
     const activeHint = pendingDelete.activeTurnCount ? `当前有 ${pendingDelete.activeTurnCount} 个进行中的回合；点击「停止并删除」会先停止运行中的任务再清理。` : "";
     return `确定删除「${navigationTitle(pendingDelete.session)}」吗？该聊天及其关联的群内成员会话将永久删除，无法恢复。${activeHint}`;
    }
    if (pendingDelete.room.type === "group") {
     const roomCount = pendingDelete.room.roomSessions?.length ?? 1;
     const cascadeCount = (pendingDelete.room.roomSessions ?? []).reduce((sum, s) => sum + (s.participantCount ?? 1), 0);
     if (pendingDelete.unknownBlocked) {
      return `无法删除群聊「${pendingDelete.room.name || "新对话"}」：${pendingDelete.unknownBlocked}。请先进入会话点击「确认无运行」完成对账后再删除。`;
     }
     const activeHint = pendingDelete.activeTurnCount ? `当前有 ${pendingDelete.activeTurnCount} 个进行中的回合；点击「停止并删除」会先停止正在运行的任务，再执行级联清理。` : "";
     return `确定删除群聊「${pendingDelete.room.name || "新对话"}」（${pendingDelete.room.workspace?.name ?? "默认工作目录"}，共 ${roomCount} 个群聊会话）吗？将同时级联删除 ${cascadeCount} 个群内成员会话（不影响各智能体的独立单聊），且无法恢复。${activeHint}`;
    }
    return `确定删除「${pendingDelete.room.name || "新对话"}」（${pendingDelete.room.workspace?.name ?? "默认工作目录"}）吗？窗口内的全部会话将一并删除，无法恢复。`;
   })()}</DialogDescription></DialogHeader><DialogFooter><Button type="button" variant="ghost" disabled={deleting} onClick={() => setPendingDelete(null)}>取消</Button><Button type="button" variant="destructive" disabled={deleting || Boolean(pendingDelete?.unknownBlocked)} onClick={() => {
    if (!pendingDelete || deleting || pendingDelete.unknownBlocked) return;
    const targetRoomId = pendingDelete.room.id;
    const targetSession = pendingDelete.session;
    const abortActive = Boolean(pendingDelete.activeTurnCount);
    setDeleting(true);
    const task = targetSession
     ? deleteRoomSession(targetRoomId, targetSession.sessionId, abortActive ? { abortActive: true } : undefined).then(async () => {
        const updated = await getRoom(targetRoomId);
        onRoomUpdated(updated);
        if (selectedId === targetRoomId && selectedSessionId === targetSession.sessionId && updated.activeRoomSessionId) {
         onSelectSession({ ...targetSession, sessionId: updated.activeRoomSessionId });
        }
        return true;
       })
     : onDelete(targetRoomId, abortActive ? { abortActive: true } : undefined);
    void task
     .then(deleted => {
      if (deleted) {
       setPendingDelete((prev) => prev?.room.id === targetRoomId ? null : prev);
       void navigation.refresh();
      }
     })
     .catch((caught: unknown) => {
      if (caught instanceof RoomDeleteConflictError && caught.code === "room_turn_active") {
       setPendingDelete((prev) => prev?.room.id === targetRoomId ? { ...prev, activeTurnCount: caught.activeTurnCount ?? 1, unknownBlocked: undefined } : prev);
      } else if (caught instanceof RoomDeleteConflictError && caught.code === "room_turn_unknown") {
       setPendingDelete((prev) => prev?.room.id === targetRoomId ? { ...prev, activeTurnCount: undefined, unknownBlocked: caught.message } : prev);
      } else {
       toast.error(caught instanceof Error ? caught.message : String(caught));
      }
     })
     .finally(() => setDeleting(false));
   }}>{deleting ? "删除中…" : pendingDelete?.activeTurnCount ? "停止并删除" : "删除"}</Button></DialogFooter></DialogContent></Dialog>

 </aside>;
}
