import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * 无依赖窗口化列表：按滚动位置计算可见区间，上下用占位 div 撑开总高度。
 * - 默认固定行高模式（itemHeight）：适用于行高一致的看板/日历项；
 * - dynamic 模式：用 ResizeObserver 测量已渲染行的真实高度并缓存，支持不等高的分组头 + 任务行。
 */
export function VirtualList<T>({ items, itemHeight, renderItem, getKey, height = 'min(60vh, 520px)',
  overscan = 4, className = '', empty, ariaLabel, dynamic = false, estimateHeight }: {
  items: T[];
  itemHeight: number;
  renderItem: (item: T, index: number) => ReactNode;
  getKey?: (item: T, index: number) => string | number;
  height?: number | string;
  overscan?: number;
  className?: string;
  empty?: ReactNode;
  ariaLabel?: string;
  dynamic?: boolean;
  estimateHeight?: (index: number) => number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(480);
  const [measured, setMeasured] = useState<Map<string, number>>(() => new Map());
  const measuredRef = useRef(measured);
  measuredRef.current = measured;
  const rowNodes = useRef(new Map<string, HTMLDivElement>());

  const total = items.length;
  const keys = items.map((it, i) => String(getKey ? getKey(it, i) : i));
  const keySig = keys.join('\u0000');

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setViewport(node.clientHeight || 480);
    measure();
    setScrollTop(node.scrollTop);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // 动态模式：观察当前渲染行的真实高度，变化超过 0.5px 才更新状态，避免抖动循环
  useEffect(() => {
    if (!dynamic || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const next = new Map(measuredRef.current);
      let changed = false;
      for (const entry of entries) {
        const el = entry.target as HTMLDivElement;
        const key = el.dataset.vkey;
        const h = el.getBoundingClientRect().height;
        if (key && h > 0 && Math.abs((next.get(key) ?? 0) - h) > 0.5) {
          next.set(key, h);
          changed = true;
        }
      }
      if (changed) { measuredRef.current = next; setMeasured(next); }
    });
    for (const node of rowNodes.current.values()) observer.observe(node);
    return () => observer.disconnect();
  }, [dynamic, keySig]);

  const heightOf = (index: number) => {
    if (!dynamic) return itemHeight;
    const hit = measured.get(keys[index]);
    if (hit !== undefined) return hit;
    return estimateHeight ? Math.max(1, estimateHeight(index)) : itemHeight;
  };

  let offsets: number[] = [];
  let totalHeight: number;
  if (dynamic) {
    offsets = new Array(total + 1);
    offsets[0] = 0;
    for (let i = 0; i < total; i++) offsets[i + 1] = offsets[i] + heightOf(i);
    totalHeight = offsets[total];
  } else {
    totalHeight = total * itemHeight;
  }

  // 数据变短时把滚动位置夹回有效范围，避免留下空白
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const max = Math.max(0, totalHeight - node.clientHeight);
    if (node.scrollTop > max) { node.scrollTop = max; setScrollTop(max); }
  }, [totalHeight]);

  let start: number;
  let end: number;
  if (dynamic) {
    start = 0;
    while (start < total && offsets[start + 1] <= scrollTop) start++;
    end = start;
    while (end < total && offsets[end] < scrollTop + viewport) end++;
    start = Math.max(0, start - overscan);
    end = Math.min(total, end + overscan);
  } else {
    start = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
    end = Math.min(total, Math.ceil((scrollTop + viewport) / itemHeight) + overscan);
  }
  const visible = items.slice(start, end);
  const topPad = dynamic ? offsets[start] : start * itemHeight;
  const bottomPad = dynamic ? Math.max(0, totalHeight - offsets[end]) : (total - end) * itemHeight;

  return (
    <div ref={ref} className={`virtual-list${dynamic ? ' dynamic' : ''}${className ? ` ${className}` : ''}`}
      style={{ height, maxWidth: '100%' }} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      role="list" aria-label={ariaLabel}>
      {total === 0 && empty}
      <div className="virtual-list-spacer" style={{ height: topPad }} aria-hidden="true" />
      {visible.map((item, i) => {
        const index = start + i;
        const key = keys[index];
        return (
          <div className="virtual-list-row" role="listitem" key={key} data-vkey={dynamic ? key : undefined}
            ref={dynamic ? (node) => { if (node) rowNodes.current.set(key, node); else rowNodes.current.delete(key); } : undefined}
            style={dynamic ? undefined : { height: itemHeight }}>
            {renderItem(item, index)}
          </div>
        );
      })}
      <div className="virtual-list-spacer" style={{ height: bottomPad }} aria-hidden="true" />
    </div>
  );
}
