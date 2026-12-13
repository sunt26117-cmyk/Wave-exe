import React, { useState, useSyncExternalStore, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { library } from '../../integration/thermalLibrary';
import {
  coordinates,
  keyOf,
  resistance,
  poles,
  type PathModel,
} from '../../modules/thermalSimulation/core/pathMatrix';
import './paths.css';

type Props = {
  channels: () => { id: string; name: string }[];
  fit: (id: string) => Promise<PathModel | undefined>;
  open: () => void;
};
export function mountLibrary(el: HTMLElement, props: Props) {
  createRoot(el).render(<PathLibrary {...props} />);
}
export function downloadJson(data: unknown, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function PathLibrary({ channels, fit, open }: Props) {
  const list = useSyncExternalStore(library.subscribe, library.read);
  const [name, setName] = useState('Q11'),
    [count, setCount] = useState(4),
    [col, setCol] = useState(1);
  const [auto, setAuto] = useState(false),
    [advance, setAdvance] = useState('column'),
    [note, setNote] = useState('');
  const [selected, select] = useState<string[]>([]),
    [batch, setBatch] = useState<string[]>([]);
  const [available, setAvailable] = useState<ReturnType<Props['channels']>>([]),
    [busy, setBusy] = useState(false);
  const [boundary, setBoundary] = useState(''),
    [detail, setDetail] = useState('');
  const chosen = list.filter((p) => selected.includes(p.name));
  const report = (e: unknown) => setNote(String(e));
  function store(models: PathModel[], update = false) {
    const old = library.read(),
      names = models.map((p) => p.name);
    const duplicates = old.filter((p) => names.includes(p.name));
    if (duplicates.length && !update)
      throw Error('名称已存在 ' + duplicates.map((p) => p.name).join('、') + '，请改名或使用更新');
    const next = models.map((p) => ({
      ...p,
      boundary,
      updated: new Date().toISOString(),
      version: (old.find((x) => x.name === p.name)?.version ?? 0) + 1,
    }));
    library.save([...old.filter((p) => !names.includes(p.name)), ...next]);
    select([...new Set([...selected, ...names])]);
    setNote('已保存 ' + names.join('、'));
    if (advance !== 'off') {
      const order = Array.from({ length: count ** 2 }, (_, k) => {
        const i = (k % count) + 1,
          j = Math.floor(k / count) + 1;
        return advance === 'column' ? keyOf(i, j) : keyOf(j, i);
      });
      const start = order.indexOf(names[names.length - 1]) + 1;
      const free = [...order.slice(start), ...order.slice(0, start)].find(
        (k) => !library.read().some((x) => x.name === k),
      );
      if (free) setName(free);
    }
  }
  function single(p?: PathModel, update = false) {
    try {
      if (!p) throw Error('请先成功辨识热阻');
      store([{ ...p, name: name.trim() }], update);
    } catch (e) {
      report(e);
    }
  }
  useEffect(() => {
    library.auto = auto ? (p) => single(p) : undefined;
    return () => {
      library.auto = undefined;
    };
  });
  function push(items: PathModel[]) {
    try {
      library.push(items);
      open();
    } catch (e) {
      report(e);
    }
  }
  async function run() {
    const requested = batch.filter(Boolean);
    if (new Set(requested).size !== requested.length) {
      setNote('多个测温位置选择了同一通道，请检查');
      return;
    }
    if (list.length + requested.length > 50) {
      setNote('模型库容量不足，请先整理已有模型');
      return;
    }
    setBusy(true);
    try {
      const results: PathModel[] = [],
        failed: string[] = [];
      for (const [i, id] of batch.entries())
        if (id) {
          const key = keyOf(i + 1, col);
          setNote('辨识 ' + key + ' …');
          const model = await fit(id);
          if (model) results.push({ ...model, name: key });
          else failed.push(key);
        }
      if (results.length) store(results);
      setNote(
        '保存 ' + results.length + ' 个模型' + (failed.length ? '，失败未保存 ' + failed.join('、') : ''),
      );
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }
  function rename(items: PathModel[]) {
    const text = prompt('按列表顺序输入新名称，用逗号分隔', items.map((p) => p.name).join(','));
    if (!text) return;
    try {
      const names = text.split(/[,，]/).map((s) => s.trim());
      if (names.length !== items.length) throw Error('数量不一致');
      library.save(list.map((p) => (items.includes(p) ? { ...p, name: names[items.indexOf(p)] } : p)));
      select(names);
    } catch (e) {
      report(e);
    }
  }
  return (
    <section className="rcpaths">
      <div>
        <strong>热模型库　{list.length} / 50</strong>
        <input aria-label="模型名称" value={name} onChange={(e) => setName(e.target.value)} />
        <button onClick={() => single(library.current)}>保存本次拟合</button>
        <button onClick={() => single(library.current, true)}>更新同名</button>
        <button className="go" onClick={() => push(list)}>
          全部 Push → 多热源
        </button>
        <button
          onClick={() => {
            if (library.current) push([{ ...library.current, name: name.trim(), boundary }]);
            else setNote('请先成功辨识热阻');
          }}
        >
          Push 当前拟合
        </button>
        <button onClick={() => push(chosen)}>Push 选中 ({chosen.length})</button>
      </div>
      <div>
        热源数
        <input
          type="number"
          min="1"
          max="50"
          value={count}
          onChange={(e) => {
            const n = Math.max(1, Math.min(50, Math.floor(+e.target.value)));
            setCount(n);
            setCol(Math.min(n, col));
            setBatch([]);
          }}
        />
        <select value={advance} onChange={(e) => setAdvance(e.target.value)}>
          <option value="column">先递增测温点</option>
          <option value="row">先递增加热源</option>
          <option value="off">手动命名</option>
        </select>
        <label>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />{' '}
          手动运行辨识后自动保存
        </label>
        <input placeholder="散热条件" value={boundary} onChange={(e) => setBoundary(e.target.value)} />
      </div>
      <p>Q12 表示 Q2 加热、Q1 测温。两位数编号用 Q10_12。{note}</p>
      <details
        onToggle={(e) => {
          if (e.currentTarget.open) setAvailable(channels());
        }}
      >
        <summary>多通道批量拟合 · 共用本次功率、时间范围和目标阶数，每路独立核验与降阶</summary>
        <div>
          加热源
          <select value={col} onChange={(e) => setCol(+e.target.value)}>
            {Array.from({ length: count }, (_, i) => (
              <option key={i} value={i + 1}>
                Q{i + 1}
              </option>
            ))}
          </select>
          <button
            onClick={() => {
              setAvailable(channels());
              setBatch([]);
            }}
          >
            刷新通道
          </button>
          <button className="go" disabled={busy || !batch.some(Boolean)} onClick={run}>
            批量拟合并保存
          </button>
        </div>
        <div>
          {Array.from({ length: count }, (_, i) => (
            <label key={i}>
              测温 Q{i + 1}{' '}
              <select
                value={batch[i] ?? ''}
                onChange={(e) => {
                  const copy = batch.slice();
                  copy[i] = e.target.value;
                  setBatch(copy);
                }}
              >
                <option value="">跳过</option>
                {available.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>{' '}
              → {keyOf(i + 1, col)}
            </label>
          ))}
        </div>
      </details>
      <details open={!!list.length}>
        <summary>模型管理 · 已选 {chosen.length}</summary>
        <div>
          <button onClick={() => select(list.map((p) => p.name))}>全选</button>
          <button onClick={() => select(list.filter((p) => !chosen.includes(p)).map((p) => p.name))}>
            反选
          </button>
          <button
            onClick={() =>
              select(
                list
                  .filter((p) => {
                    try {
                      coordinates(p.name);
                      return true;
                    } catch {
                      return false;
                    }
                  })
                  .map((p) => p.name),
              )
            }
          >
            选择可识别项
          </button>
          <button disabled={!chosen.length} onClick={() => rename(chosen)}>
            重命名
          </button>
          <button
            disabled={!chosen.length}
            onClick={() => {
              if (confirm('删除选中模型？')) {
                library.save(list.filter((p) => !chosen.includes(p)));
                select([]);
              }
            }}
          >
            删除选中
          </button>
          <button
            disabled={!list.length}
            onClick={() => {
              if (confirm('清空模型库？已推送矩阵保持不变。')) {
                library.save([]);
                select([]);
              }
            }}
          >
            清空
          </button>
          <button onClick={() => downloadJson(list, 'thermal-library')}>导出模型库</button>
          <label>
            导入追加
            <input
              type="file"
              accept=".json"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f)
                  try {
                    library.save([...list, ...JSON.parse(await f.text())]);
                  } catch (e) {
                    report(e);
                  }
              }}
            />
          </label>
        </div>
        <article>
          <table>
            <thead>
              <tr>
                {['选择', '名称', '参考点', '类型', 'Rth (K/W)', '最大 τ (s)', 'R²', '来源 / 版本'].map(
                  (x) => (
                    <th key={x}>{x}</th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {list.map((p) => (
                <tr key={p.name}>
                  <td>
                    <input
                      type="checkbox"
                      checked={chosen.includes(p)}
                      onChange={(e) =>
                        select(
                          e.target.checked ? [...selected, p.name] : selected.filter((n) => n !== p.name),
                        )
                      }
                    />
                  </td>
                  <td>
                    <button onClick={() => setDetail(p.name === detail ? '' : p.name)}>{p.name}</button>
                  </td>
                  <td>{p.plane === 'pad' ? '焊盘' : '结温'}</td>
                  <td>
                    {p.kind} ×{p.stages.length}
                  </td>
                  <td>{resistance(p).toPrecision(5)}</td>
                  <td>{Math.max(0, ...poles(p).map((x) => x.tau)).toPrecision(4)}</td>
                  <td>{p.score?.toFixed(4)}</td>
                  <td>
                    {p.origin} {p.boundary} v{p.version}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </article>
        {list
          .filter((p) => p.name === detail)
          .map((p) => (
            <p key={p.name}>
              {p.name} · {p.updated} · R / C　{p.stages.map((x) => x.r + ' / ' + x.c).join('　')}
            </p>
          ))}
      </details>
    </section>
  );
}
