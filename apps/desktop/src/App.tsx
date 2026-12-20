import { lazy, Suspense, useEffect } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { AnimatePresence } from 'framer-motion';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { ChatPane } from './components/ChatPane';
import { Workbench } from './components/Workbench';
import { useAppStore } from './store/useAppStore';

// 设置 / 模型管理弹窗默认关闭：懒加载并只在打开时挂载，不占启动关键路径
const SettingsDialog = lazy(() =>
  import('./components/SettingsDialog').then((module) => ({ default: module.SettingsDialog })),
);
const ModelManagerDialog = lazy(() =>
  import('./components/ModelManagerDialog').then((module) => ({ default: module.ModelManagerDialog })),
);

export default function App() {
  const init = useAppStore((state) => state.init);
  const floating = useAppStore((state) => state.floating);
  const panelOpen = useAppStore((state) => state.panelOpen);
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const modelManagerOpen = useAppStore((state) => state.modelManagerOpen);

  useEffect(() => {
    void init();
  }, [init]);

  return (
    <Tooltip.Provider delayDuration={320} skipDelayDuration={180}>
      <div className="flex h-screen flex-col overflow-hidden bg-canvas text-ink">
        <TitleBar />
        <div className="flex min-h-0 flex-1">
          {!floating && <Sidebar />}
          <ChatPane />
          <AnimatePresence initial={false}>
            {panelOpen && !floating && <Workbench key="workbench" />}
          </AnimatePresence>
        </div>
        {settingsOpen && (
          <Suspense fallback={null}>
            <SettingsDialog />
          </Suspense>
        )}
        {modelManagerOpen && (
          <Suspense fallback={null}>
            <ModelManagerDialog />
          </Suspense>
        )}
      </div>
    </Tooltip.Provider>
  );
}
