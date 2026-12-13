import { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useAppStore } from '../store/useAppStore';
import { TabStrip, WorkbenchHeader, WorkbenchTabs } from './WorkbenchTabs';

const MIN_WIDTH = 320;
// 真实站点（登录弹窗、后台表格、视频页）基本按 1200px 以上设计，面板只放到 560 会把
// 固定定位的弹窗整块裁掉，Agent 拿到坐标也点不到。上限放宽到 1100，并在拖拽时按窗口
// 宽度留出对话区，避免把主界面挤没。
const MAX_WIDTH = 1100;
const MIN_MAIN_WIDTH = 360;

export function Workbench() {
  const tab = useAppStore((state) => state.tab);
  const setTab = useAppStore((state) => state.setTab);
  const setPanelOpen = useAppStore((state) => state.setPanelOpen);
  const [width, setWidth] = useState(() => Number(localStorage.getItem('codex-workbench-width')) || 384);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  // 上次存的宽度可能比当前窗口还大（换了小屏或窗口被缩窄），挂载和缩放时收回来
  useEffect(() => {
    const clamp = () => {
      const cap = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - MIN_MAIN_WIDTH));
      setWidth((prev) => Math.min(prev, cap));
    };
    clamp();
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, []);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    drag.current = { startX: event.clientX, startWidth: width };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const cap = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - MIN_MAIN_WIDTH));
    const next = Math.min(cap, Math.max(MIN_WIDTH, drag.current.startWidth + (drag.current.startX - event.clientX)));
    setWidth(next);
  };

  const onPointerUp = () => {
    if (!drag.current) return;
    drag.current = null;
    localStorage.setItem('codex-workbench-width', String(width));
  };

  return (
    <motion.aside
      initial={{ opacity: 0, x: 12 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 12 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      style={{ width }}
      className="relative flex shrink-0 flex-col border-l border-line bg-panel"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        className="absolute -left-[3px] top-0 z-10 h-full w-[5px] cursor-col-resize transition-colors hover:bg-accent/30"
      />
      <WorkbenchHeader onClose={() => setPanelOpen(false)} />
      <TabStrip tab={tab} onChange={setTab} />
      <div className="min-h-0 flex-1">
        <WorkbenchTabs tab={tab} />
      </div>
    </motion.aside>
  );
}
