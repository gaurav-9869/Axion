import React, { useState } from 'react';
import { UserSettings } from '../types';
import { AxIcon } from './AxionIcons';
import { sound } from '../utils/sound';
import { useViewportProfile } from '../hooks/useViewportProfile';

export interface NavigationDockProps {
  currentTab: string;
  setTab: (tab: string) => void;
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
  profileImg?: string | null;
  userSettings?: UserSettings;
  revisionBadgeCount?: number;
}

export default function NavigationDock({
  currentTab,
  setTab,
  setIsOpen,
  revisionBadgeCount = 0
}: NavigationDockProps) {
  const profile = useViewportProfile();
  const [isCollapsed, setIsCollapsed] = useState<boolean>(false);

  const navItems = [
    { id: 'command', label: 'Tracker', icon: 'tasks' },
    {
      id: 'revision',
      label: 'Revision',
      icon: 'revise',
      badge: revisionBadgeCount > 0 ? revisionBadgeCount : undefined
    },
    { id: 'archive', label: 'Archive', icon: 'archive' },
    { id: 'analysis', label: 'Analysis', icon: 'analysis' },
    { id: 'weekly', label: 'Goals', icon: 'goals' },
    { id: 'settings', label: 'Settings', icon: 'settings' }
  ];

  const activeNavIndex = navItems.findIndex(item => item.id === currentTab);

  const onSelectRoute = (id: string) => {
    if (id !== currentTab) {
      sound.playNav();
    } else {
      sound.playTap();
    }
    setTab(id);
    setIsOpen(false);
  };

  // Profile 3: Smartphone (360px-430px, 9:19.5 / 9:20) — Fixed 56px bottom nav bar with real blur & adaptive surface
  if (profile === 'mobile') {
    return (
      <nav
        aria-label="Mobile Navigation"
        className="axion-dock-l1 fixed bottom-0 left-0 right-0 h-[56px] z-[75] flex items-center justify-around px-1.5 rounded-none border-x-0 border-b-0 border-t ax-border-glass select-none"
      >
        {navItems.map(route => {
          const isActive = currentTab === route.id;
          return (
            <button
              key={route.id}
              onClick={() => onSelectRoute(route.id)}
              aria-label={route.label}
              title={route.label}
              className={`ax-pressable relative flex-1 min-w-[44px] min-h-[44px] h-[46px] max-w-[64px] flex items-center justify-center rounded-xl cursor-pointer border ${
                isActive
                  ? 'ax-accent-pill font-semibold'
                  : 'ax-text-muted hover:ax-text border-transparent'
              }`}
            >
              <svg className="ax-icon w-5 h-5 shrink-0 stroke-current">
                <use href={`#ax-${route.icon}`} />
              </svg>
              {route.badge !== undefined && (
                <span className="ax-accent-btn absolute top-0.5 right-1.5 w-4 h-4 rounded-full text-[9px] font-mono font-bold flex items-center justify-center tabular-nums">
                  {route.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    );
  }

  // Profile 2: Tablet Portrait (~712x1067) & Split-Screen (~530x712) — Auto-collapsed slim 64px icon rail
  // Profile 1: Tablet Landscape (~1067x712) & Desktop — 220px wide, user-collapsible to 68px icon rail
  const isCompactForced = profile === 'tablet-compact';
  const showCompactRail = isCompactForced || isCollapsed;
  const sidebarWidthClass = isCompactForced
    ? 'w-[64px] p-2 rounded-[20px]'
    : isCollapsed
    ? 'w-[68px] p-2.5 rounded-[24px]'
    : 'w-[220px] p-3.5 rounded-[24px]';

  return (
    <aside
      className={`flex static shrink-0 h-full z-[40] axion-dock-l1 flex-col justify-between select-none transition-[width,padding] duration-180 ease-[var(--ease-standard)] ${sidebarWidthClass}`}
    >
      <div className="flex flex-col gap-5 w-full min-h-0">
        {/* Brand Header with Collapse / Expand Toggle (Landscape only) */}
        <div
          className={`flex items-center pt-1 ${
            showCompactRail ? 'justify-center px-0' : 'justify-between px-2'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              if (!isCompactForced) {
                sound.playToggle();
                setIsCollapsed(prev => !prev);
              }
            }}
            className="ax-pressable min-h-[44px] min-w-[44px] flex items-center justify-center gap-3 cursor-pointer"
            title={
              isCompactForced
                ? 'Axion'
                : isCollapsed
                ? 'Expand Sidebar'
                : 'Collapse Sidebar'
            }
          >
            <img
              src="https://lh3.googleusercontent.com/aida-public/AB6AXuAobVYE0QokyD3GCSUhKvgVu4VEsx-UrFhvGlrtVdm1KkhyGXgObNLGGrYQyMeMWPK4V6n8OBoSQ1EyrZBJIAaS31dD0zYX0hg_mIsPF1nNWGypveB4wqnM9K1-jfB66n6ds-sGq0TbxFplPJtIl6Cti8P8xveTxRWudRY51pp6Qvg55l65tpE5CWTa6rCVJODVjJFnUzms3Umz-Z39yW2YFpoUCfcf-nOIeCS5JBS8SSKc_Bd9zDbUCwXfSZ3tobyc1Io"
              alt="Axion Logo"
              className="w-8 h-8 rounded-xl object-cover ring-1 ring-white/10 shadow-sm shrink-0"
            />
            {!showCompactRail && (
              <div className="flex items-center gap-2 overflow-hidden">
                <span className="text-[17px] font-bold tracking-tight ax-text leading-none">
                  Axion
                </span>
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: 'var(--accent-primary)' }}
                />
              </div>
            )}
          </button>
        </div>

        {/* Primary Navigation Items with Autonomous Sliding Glider Track */}
        <nav className="relative flex flex-col gap-1.5 w-full">
          {activeNavIndex >= 0 && (
            <div
              aria-hidden="true"
              className="dock-active-glider left-0 right-0 h-[44px]"
              style={{
                transform: `translate3d(0, ${activeNavIndex * 50}px, 0)`
              }}
            />
          )}

          {navItems.map(route => {
            const isActive = currentTab === route.id;
            return (
              <button
                key={route.id}
                onClick={() => onSelectRoute(route.id)}
                title={route.label}
                aria-label={route.label}
                className={`ax-pressable relative z-10 h-[44px] min-h-[44px] w-full flex items-center ${
                  showCompactRail ? 'justify-center px-0' : 'justify-between px-3.5'
                } py-2.5 rounded-xl cursor-pointer ${
                  isActive
                    ? 'ax-text font-semibold'
                    : 'ax-text-muted hover:ax-text'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <svg className="ax-icon w-5 h-5 shrink-0 stroke-current">
                    <use href={`#ax-${route.icon}`} />
                  </svg>
                  {!showCompactRail && (
                    <span className="text-xs tracking-wide whitespace-nowrap overflow-hidden ml-1">
                      {route.label}
                    </span>
                  )}
                </div>

                {!showCompactRail && route.badge !== undefined && (
                  <span className="ax-accent-pill px-1.5 py-0.5 rounded-md text-[10px] font-mono font-bold tabular-nums border">
                    {route.badge}
                  </span>
                )}

                {showCompactRail && route.badge !== undefined && (
                  <span className="ax-accent-btn absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full text-[9px] font-mono font-bold flex items-center justify-center tabular-nums">
                    {route.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Bottom Sidebar Collapse Toggle Pill */}
      {!isCompactForced && (
        <div className="pt-3 border-t ax-border-subtle flex flex-col gap-1.5 w-full">
          <button
            type="button"
            onClick={() => setIsCollapsed(prev => !prev)}
            className={`ax-pressable min-h-[44px] w-full flex items-center ${
              isCollapsed ? 'justify-center px-0' : 'gap-3 px-3.5'
            } py-2.5 rounded-[14px] text-xs ax-text-muted hover:ax-text cursor-pointer`}
            title={isCollapsed ? 'Expand Sidebar' : 'Compact Sidebar'}
          >
            <AxIcon
              name={isCollapsed ? 'chevron-right' : 'chevron-left'}
              className="w-4 h-4"
            />
            {!isCollapsed && (
              <span className="text-xs tracking-wide whitespace-nowrap overflow-hidden">
                Compact
              </span>
            )}
          </button>
        </div>
      )}
    </aside>
  );
}
