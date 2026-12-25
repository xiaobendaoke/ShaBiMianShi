/** @fileoverview 渲染进程根组件，负责区分主工作区与悬浮窗并管理全局会话与同步状态。 */

import {RuntimeGate} from './components/RuntimeGate';
import React, { useState, useEffect } from 'react';
import { Sidebar, NavTab } from './components/Sidebar';
import { CopilotView } from './components/CopilotView';
import { KnowledgeBaseView } from './components/KnowledgeBaseView';
import { ModelConfigView } from './components/ModelConfigView';
import { SettingsView } from './components/SettingsView';
import { SessionHistoryView } from './components/SessionHistoryView';
import { FloatingWindowView } from './components/FloatingWindowView';
import { DocumentRecord, Library, SessionRecord } from '../../main/types';
import { SessionList } from './components/SessionList';
import { SessionConfigModal, SessionConfigDraft } from './components/SessionConfigModal';
import { LanSyncModal } from './components/LanSyncModal';
import type { LanSyncStatus } from '../../shared/lanSync';
import type { FloatingConfigPatch, FloatingState } from '../../shared/floating';

/** 应用根组件，根据 URL Hash 切换运行在主工作区或独立悬浮窗模式。 */
export default function App() {
  const isFloatingWindow = window.location.hash.includes('floating');
  return (
    <RuntimeGate hideChrome={isFloatingWindow}>
      {isFloatingWindow ? <FloatingWindowView /> : <WorkspaceApp />}
    </RuntimeGate>
  );
}
function WorkspaceApp() {
  const [currentTab, setCurrentTab] = useState<NavTab>('copilot');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    return localStorage.getItem('sb_sidebar_collapsed') === 'true';
  });
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [currentLibrary, setCurrentLibrary] = useState<Library | null>(null);
  const [currentSession, setCurrentSession] = useState<SessionRecord | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionModal, setSessionModal] = useState<{ mode: 'create' } | { mode: 'edit'; session: SessionRecord } | null>(null);
  const [lanSyncOpen, setLanSyncOpen] = useState(false);
  const [lanSyncStatus, setLanSyncStatus] = useState<LanSyncStatus | null>(null);
  const [floatingState, setFloatingState] = useState<FloatingState | null>(null);

  const loadLibraries = async () => {
    const [list, docs]: [Library[], DocumentRecord[]] = await Promise.all([
      (window as any).api.getLibraries(),
      (window as any).api.getDocuments()
    ]);
    setLibraries(list);
    setDocuments(docs);
    setCurrentLibrary(prev => (prev && list.some(l => l.id === prev.id) ? prev : (list[0] ?? null)));
  };

  const loadSession = async (keepSelection = true) => {
    const list: SessionRecord[] = await (window as any).api.getSessions();
    setSessions(list);
    if (!keepSelection) {
      // 应用冷启动时保持空白画布，不自动选中历史会话。
      setCurrentSession(null);
      return;
    }
    setCurrentSession(previous => previous ? (list.find(s => s.id === previous.id) || null) : null);
  };
  const selectSession = async (session:SessionRecord) => {
    await (window as any).api.selectSession(session.id);
    setCurrentSession(session);setCurrentTab('copilot');
  };
  const updateLocalSession = (session:SessionRecord) => {
    setCurrentSession(session);
    setSessions(previous=>previous.map(s=>s.id===session.id?session:s).sort((a,b)=>b.updatedAt-a.updatedAt));
  };
  const createSessionFromDraft = async (draft: SessionConfigDraft) => {
    const now = Date.now();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      title: draft.title,
      targetRole: draft.targetRole,
      jobDescription: draft.jobDescription,
      libraryIds: draft.libraryIds,
      documentIds: draft.documentIds,
      strategy: currentSession?.strategy ?? 'docs_and_general',
      promptStyle: 'standard',
      language: currentSession?.language || 'C17',
      createdAt: now,
      updatedAt: now
    };
    await (window as any).api.saveSession(session);
    await selectSession(session);
    await loadSession();
  };
  const editSessionFromDraft = async (target: SessionRecord, draft: SessionConfigDraft) => {
    const updated: SessionRecord = {
      ...target,
      title: draft.title,
      targetRole: draft.targetRole,
      jobDescription: draft.jobDescription,
      libraryIds: draft.libraryIds,
      documentIds: draft.documentIds,
      updatedAt: Date.now()
    };
    await (window as any).api.saveSession(updated);
    if (currentSession?.id === updated.id) {
      updateLocalSession(updated);
    }
    await loadSession();
  };
  const deleteSession = async (session:SessionRecord) => {
    await (window as any).api.deleteSession(session.id);await loadSession();
  };

  useEffect(() => {
    loadLibraries();
    void loadSession(false);
    void (window as any).api.lanSyncGetStatus?.().then((status: LanSyncStatus) => {
      setLanSyncStatus(status);
    }).catch(() => {});
    void (window as any).api.getFloatingState?.().then((state: FloatingState) => {
      setFloatingState(state);
    }).catch(() => {});
    const unsubIngest = (window as any).api.onIngestionProgress?.(() => { void loadLibraries(); });
    const unsubLan = (window as any).api.onLanSyncStatus?.((status: LanSyncStatus) => {
      setLanSyncStatus(status);
    });
    const unsubFloating = (window as any).api.onFloatingStateChanged?.((state: FloatingState) => {
      setFloatingState(state);
    });
    const syncRemoteSession = async (payload: { sessionId: string | null }, capturing = false) => {
      if (!payload?.sessionId) {
        setCurrentSession(null);
        return;
      }
      try {
        const list: SessionRecord[] = (await (window as any).api.getSessions?.()) || [];
        setSessions(list);
        const matched = list.find(s => s.id === payload.sessionId) || null;
        if (matched) {
          setCurrentSession(prev => (prev?.id === matched.id ? prev : matched));
          setCurrentTab(tab => (!capturing && (tab === 'knowledge' || tab === 'models' || tab === 'settings' || tab === 'history') ? tab : 'copilot'));
        }
      } catch {
        // 忽略瞬时会话同步异常。
      }
    };
    const unsubSession = (window as any).api.onChatSessionSelected?.((payload: { sessionId: string | null }) => {
      void syncRemoteSession(payload);
    });
    const unsubPreview = (window as any).api.onScreenPreview?.((payload: { sessionId?: string | null }) => {
      if (payload?.sessionId) {
        void syncRemoteSession({ sessionId: payload.sessionId }, true);
      }
    });
    const unsubSessionUpdated = (window as any).api.onChatSessionUpdated?.((updated: SessionRecord) => {
      if (!updated?.id) return;
      setSessions(prev => prev.map(s => (s.id === updated.id ? updated : s)));
      setCurrentSession(prev => (prev?.id === updated.id ? updated : prev));
    });
    return () => {
      unsubIngest?.();
      unsubLan?.();
      unsubFloating?.();
      unsubSession?.();
      unsubPreview?.();
      unsubSessionUpdated?.();
    };
  }, []);

  const handleToggleFloating = async () => {
    await (window as any).api.toggleFloatingWindow();
  };

  const handleUpdateFloating = async (patch: FloatingConfigPatch) => {
    const next = await (window as any).api.updateFloatingConfig?.(patch);
    if (next) setFloatingState(next);
  };

  const handleResetFloating = async () => {
    const next = await (window as any).api.resetFloatingConfig?.();
    if (next) setFloatingState(next);
  };

  const handleUpdateSession = async (updated: Partial<SessionRecord>) => {
    if (!currentSession) return;
    const next = { ...currentSession, ...updated, updatedAt: Date.now() };
    await (window as any).api.saveSession(next);
    updateLocalSession(next);
  };

  const handleToggleSidebar = () => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      localStorage.setItem('sb_sidebar_collapsed', String(next));
      return next;
    });
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden text-label font-sans">
      <Sidebar
        currentTab={currentTab}
        onSelectTab={setCurrentTab}
        onToggleFloating={handleToggleFloating}
        onOpenLanSync={() => {
          void (window as any).api.lanSyncGetStatus?.().then(setLanSyncStatus).catch(() => {});
          void (window as any).api.lanSyncCheckFirewall?.().then(setLanSyncStatus).catch(() => {});
          setLanSyncOpen(true);
        }}
        lanSyncEnabled={Boolean(lanSyncStatus?.enabled)}
        lanSyncClients={lanSyncStatus?.connectedClients ?? 0}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
      >
        <SessionList
          sessions={sessions}
          currentId={currentSession?.id}
          collapsed={sidebarCollapsed}
          onExpand={handleToggleSidebar}
          onSelect={selectSession}
          onRequestCreate={() => { void loadLibraries(); setSessionModal({ mode: 'create' }); }}
          onRequestEdit={session => { void loadLibraries(); setSessionModal({ mode: 'edit', session }); }}
          onDelete={deleteSession}
        />
      </Sidebar>

      <main className="flex-1 flex min-w-0 overflow-hidden bg-canvas">
        {/* 仅隐藏而非卸载 CopilotView，确保切换侧栏标签时流式生成与音频监听状态不中断。 */}
        <div className="flex flex-1 overflow-hidden" style={{display: currentTab === 'copilot' ? 'flex' : 'none'}}>
          <CopilotView
            currentSession={currentSession}
            libraries={libraries}
            documents={documents}
            onSessionChange={updateLocalSession}
            onEditSession={() => {
              if (currentSession) {
                void loadLibraries();
                setSessionModal({ mode: 'edit', session: currentSession });
              } else {
                void loadLibraries();
                setSessionModal({ mode: 'create' });
              }
            }}
          />
        </div>
        {currentTab === 'knowledge' && (
          <KnowledgeBaseView
            libraries={libraries}
            currentLibrary={currentLibrary}
            onSelectLibrary={setCurrentLibrary}
            onRefreshLibraries={loadLibraries}
          />
        )}
        {currentTab === 'history' && (
          <SessionHistoryView
            currentSession={currentSession}
            onSelectSession={s => {
              void selectSession(s);
            }}
            onRefreshSessions={loadSession}
          />
        )}
        {currentTab === 'models' && <ModelConfigView />}
        {currentTab === 'settings' && (
          <SettingsView
            currentSession={currentSession}
            onUpdateSession={handleUpdateSession}
            floatingState={floatingState}
            onUpdateFloating={handleUpdateFloating}
            onResetFloating={handleResetFloating}
            onToggleFloating={handleToggleFloating}
          />
        )}
      </main>
      {sessionModal && (
        <SessionConfigModal
          mode={sessionModal.mode}
          initialSession={sessionModal.mode === 'edit' ? sessionModal.session : null}
          defaultSession={currentSession}
          libraries={libraries}
          onClose={() => setSessionModal(null)}
          onOpenKnowledgeBase={() => setCurrentTab('knowledge')}
          onSubmit={draft =>
            sessionModal.mode === 'create'
              ? createSessionFromDraft(draft)
              : editSessionFromDraft(sessionModal.session, draft)
          }
        />
      )}
      {lanSyncOpen && (
        <LanSyncModal
          status={lanSyncStatus}
          onClose={() => setLanSyncOpen(false)}
          onStatusChange={setLanSyncStatus}
        />
      )}
    </div>
  );
}
