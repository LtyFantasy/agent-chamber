'use client';

import { createContext, useContext } from 'react';

export type ShellSearchInputRegistrar = (node: HTMLInputElement | null) => void;
export const SHELL_SEARCH_NAVIGATE_EVENT = 'agent-chamber:shell-search-navigate';
export interface ShellSearchNavigateDetail {
  /** Idempotent continuation supplied by Shell; guards may defer or reject it. */
  proceed: () => void;
}

/** Shell owns the actual ref and navigation intent; the scene only registers its native input. */
export const ShellSearchInputContext = createContext<ShellSearchInputRegistrar | null>(null);

export function useShellSearchInputRegistration(): ShellSearchInputRegistrar | null {
  return useContext(ShellSearchInputContext);
}
