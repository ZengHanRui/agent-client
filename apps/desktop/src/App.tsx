import { useEffect } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { AnimatePresence } from 'framer-motion';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { ChatPane } from './components/ChatPane';
import { Workbench } from './components/Workbench';
import { SettingsDialog } from './components/SettingsDialog';
import { ModelManagerDialog } from './components/ModelManagerDialog';
import { useAppStore } from './store/useAppStore';

export default function App() {
  const init = useAppStore((state) => state.init);
  const floating = useAppStore((state) => state.floating);
  const panelOpen = useAppStore((state) => state.panelOpen);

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
        <SettingsDialog />
        <ModelManagerDialog />
      </div>
    </Tooltip.Provider>
  );
}
