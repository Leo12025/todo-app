import { useEffect, useState } from 'react';
import { api } from '../api';

const PREFIX_RE = /^[A-Za-z][A-Za-z0-9_-]{1,11}$/;

/** 项目编号前缀输入：格式即时校验 + 按项目名称推荐可用前缀 + 已有任务时只读 */
export function ProjectPrefixField({ name, value, onChange, disabled, excludeId }: {
  name: string; value: string; onChange: (v: string) => void; disabled?: boolean; excludeId?: string;
}) {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  useEffect(() => {
    if (disabled || !name.trim()) { setSuggestions([]); return; }
    let alive = true;
    const timer = setTimeout(() => {
      const qs = `?name=${encodeURIComponent(name)}${excludeId ? `&excludeId=${encodeURIComponent(excludeId)}` : ''}`;
      api.get<string[]>(`/projects/suggest-prefix${qs}`)
        .then((list) => { if (alive) setSuggestions(list); })
        .catch(() => { if (alive) setSuggestions([]); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [name, excludeId, disabled]);

  const invalid = !!value && !PREFIX_RE.test(value.trim().toUpperCase());
  return (
    <div className="prefix-field">
      <label className="field"><span>编号前缀</span>
        <input value={value} disabled={disabled} maxLength={12}
          placeholder="如：SY（2–12 位，字母开头）"
          onChange={(e) => onChange(e.target.value.toUpperCase())} />
        {invalid && <small className="inline-error">须为 2–12 位、字母开头，仅含字母/数字/下划线/连字符</small>}
        {disabled && <small>该项目已有任务，编号前缀不可修改（避免历史任务编号与新前缀不一致）</small>}
      </label>
      {!disabled && suggestions.length > 0 && (
        <div className="prefix-suggestions">
          <small>根据项目名称建议（重名已自动排除，点击选用）：</small>
          <div className="tag-options">
            {suggestions.map((s) => <button key={s} type="button"
              className={`tag-option${value === s ? ' on' : ''}`} onClick={() => onChange(s)}>{s}</button>)}
          </div>
        </div>
      )}
    </div>
  );
}
