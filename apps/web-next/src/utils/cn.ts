/** 新版 Web 视觉与公共交互；主题参数由 src/theme 统一提供。 */
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
