import { useMemo, useState } from 'react';
import { divButton } from './a11y';
import type { Tag, TagGroup } from '@shared/types';

/** 分组标签选择器：同组多选（或），跨组组合（与）；支持搜索、折叠与快捷新建 */
export function TagPicker({
  groups, tags, selectedIds, onChange, onQuickCreate,
}: {
  groups: TagGroup[];
  tags: Tag[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  onQuickCreate?: (groupId: string, name: string) => Promise<Tag | null>;
}) {
  const [q, setQ] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [creatingGroup, setCreatingGroup] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  const byGroup = useMemo(() => {
    const map = new Map<string, Tag[]>();
    for (const g of groups) map.set(g.id, []);
    for (const t of tags) {
      if (q && !(t.name.toLowerCase().includes(q.toLowerCase()) || t.groupName.includes(q))) continue;
      map.set(t.groupId, [...(map.get(t.groupId) ?? []), t]);
    }
    return map;
  }, [groups, tags, q]);

  const toggle = (id: string) => {
    onChange(selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  };

  const create = async (groupId: string) => {
    if (!onQuickCreate || !newName.trim() || busy) return;
    setBusy(true);
    try {
      const tag = await onQuickCreate(groupId, newName.trim());
      if (tag) onChange([...selectedIds, tag.id]);
      setNewName(''); setCreatingGroup(null);
    } finally { setBusy(false); }
  };

  return (
    <div className="tag-picker" onClick={(e) => e.stopPropagation()}>
      <input className="tag-search" placeholder="搜索标签…" value={q} onChange={(e) => setQ(e.target.value)} />
      {selectedIds.length > 0 && <div className="tag-picker-foot">
        <span>已选 {selectedIds.length} 个</span>
        <button onClick={() => onChange([])}>清空</button>
      </div>}
      <div className="tag-groups">
        {groups.map((g) => {
          const list = byGroup.get(g.id) ?? [];
          if (q && !list.length && !g.name.includes(q)) return null;
          const closed = collapsed.has(g.id);
          return (
            <div key={g.id} className="tag-group">
              <div className="tag-group-head" {...divButton(() => setCollapsed((s) => {
                const n = new Set(s); n.has(g.id) ? n.delete(g.id) : n.add(g.id); return n;
              }), `${closed ? '展开' : '折叠'}标签分组 ${g.name}`)}>
                <span className={`chev${closed ? ' collapsed' : ''}`}>⌄</span>
                <i className="tag-dot" style={{ background: g.color ?? '#2563EB' }} />
                <strong>{g.name}</strong>
                <small>{list.filter((t) => selectedIds.includes(t.id)).length || ''}</small>
              </div>
              {!closed && <div className="tag-options">
                {list.map((t) => (
                  <button key={t.id} type="button" className={`tag-option${selectedIds.includes(t.id) ? ' on' : ''}`}
                    onClick={() => toggle(t.id)} title={`${t.groupName} / ${t.name}`}>
                    <i className="tag-dot" style={{ background: t.color ?? g.color ?? '#2563EB' }} />
                    {t.name}
                  </button>
                ))}
                {onQuickCreate && (creatingGroup === g.id ? (
                  <div className="tag-create-row">
                    <input value={newName} placeholder="新标签名称" onChange={(e) => setNewName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') void create(g.id); }} />
                    <button className="primary" disabled={busy || !newName.trim()} onClick={() => void create(g.id)}>添加</button>
                    <button onClick={() => { setCreatingGroup(null); setNewName(''); }}>×</button>
                  </div>
                ) : (
                  <button type="button" className="tag-option add" onClick={() => { setCreatingGroup(g.id); setNewName(''); }}>+ 新建</button>
                ))}
              </div>}
            </div>
          );
        })}
      </div>
      <div className="tag-picker-hint">同组多选取「或」，不同组之间取「与」</div>
    </div>
  );
}
