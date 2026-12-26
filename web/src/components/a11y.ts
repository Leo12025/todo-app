import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusable(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true'
      && (el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement));
}

/**
 * 弹窗焦点陷阱：激活时把焦点移入容器，Tab / Shift+Tab 在容器内循环，
 * Esc 可触发关闭回调；关闭（卸载或 active 变 false）后把焦点归还给打开前的元素。
 */
export function useFocusTrap<T extends HTMLElement>(
  ref: RefObject<T | null>,
  active: boolean,
  onEscape?: () => void,
): void {
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const node = ref.current;
    if (!node) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!node.contains(previous)) {
      const first = focusable(node)[0];
      if (first) first.focus();
      else {
        if (!node.hasAttribute('tabindex')) node.tabIndex = -1;
        node.focus();
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { escapeRef.current?.(); return; }
      if (e.key !== 'Tab') return;
      const list = focusable(node);
      if (!list.length) { e.preventDefault(); node.focus(); return; }
      const first = list[0];
      const last = list[list.length - 1];
      const activeEl = document.activeElement;
      if (e.shiftKey && (activeEl === first || !node.contains(activeEl))) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (activeEl === last || !node.contains(activeEl))) {
        e.preventDefault(); first.focus();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!node.contains(e.target as Node)) {
        const first = focusable(node)[0];
        (first ?? node).focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('focusin', onFocusIn);
      if (previous && previous.isConnected) previous.focus();
    };
  }, [ref, active]);
}

/** 把「用 div 承载点击」的行补齐成键盘可操作的按钮语义 */
export type DivButtonProps = {
  role: 'button';
  tabIndex: 0;
  'aria-label'?: string;
  onClick: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
};

export function divButton(onActivate: () => void, label?: string): DivButtonProps {
  return {
    role: 'button',
    tabIndex: 0,
    ...(label ? { 'aria-label': label } : {}),
    onClick: (e) => { onActivate(); },
    onKeyDown: (e) => {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      onActivate();
    },
  };
}
