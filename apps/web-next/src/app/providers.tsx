'use client';
import type { ReactNode } from 'react';
import AuthFrame from '../components/auth/AuthFrame';
import { AuthProvider } from '../components/auth/AuthProvider';
import { ToastProvider } from '../ui';
import { ThemeProvider } from '../theme/ThemeProvider';

/** Notifications wrap the session owner; the route frame decides between Login and Shell. */
export default function Providers({ children }: { children: ReactNode }) {
  return <ThemeProvider><ToastProvider><AuthProvider><AuthFrame>{children}</AuthFrame></AuthProvider></ToastProvider></ThemeProvider>;
}
