import { createElement } from 'react';

// 云端没有 Electron 媒体协议；Logo 沿用共享组件的默认资源和网页动画插槽。
export const useAppearanceMedia = () => ({ icon: null, home: null });
export const refreshAppearanceMedia = async () => undefined;

// 当前宿主不接受专家绑定、临时目录或隔离工作树，不启动对应的订阅和探测。
export const startExpertsSync = () => undefined;
export const UpdateBanner = () => null;
export const StartupAnimationRows = () => createElement('span', { hidden: true, className: 'cloud-no-startup' });
export const TemporaryWorkspacePicker = () => null;
export const useWorktreeProjectMenuItems = () => [];
export { WorktreeBadge, WorktreeDialogs, useWorktreeDeleteLossText, useWorktreeSessionMenuItems }
  from '../../desktop/src/features/worktree/WorktreeSidebarParts';
