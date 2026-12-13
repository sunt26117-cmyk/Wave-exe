import React, { useState, useSyncExternalStore } from 'react';
import { library } from '../../integration/thermalLibrary';
import {
  checkPaths,
  coordinates,
  keyOf,
  mapPaths,
  matrixModel,
  poles,
  resistance,
  type PathModel,
  type Paths,
} from '../../modules/thermalSimulation/core/pathMatrix';
import type { StepResponseThermalModel, ThermalResult } from '../../contracts/thermalContracts';
import { downloadJson } from './PathLibrary';

type Props = {
  model: StepResponseThermalModel;
  apply: (m: StepResponseThermalModel) => void;
  result: ThermalResult | null;
};
export function PathMatrix({ model, apply, result }: Props) {
  const list = useSyncExternalStore(library.subscribe, library.read);
  const [edit, setEdit] = useState(''),
    [msg, setMsg] = useState(''),
    [view, setView] = useState('热阻');
  const n = model.sourceIds.length,
    paths = model.paths!,
    ids = model.sourceIds;
  const { missing, errors, warnings } = checkPaths(paths, n);
  const update = (next: Paths, size = n, labels = model.padLabels) => apply(matrixModel(next, size, labels));
  function resize(size: number) {
    if (size < 1 || size > 50 || !Number.isInteger(size)) return;
    if (size < n && !confirm('删除末尾热源及其行列？')) return;
    setEdit('');
    update(
      Object.fromEntries(
        Object.entries(paths).filter(([key]) => {
          const { i, j } = coordinates(key);
          return i <= size && j <= size;
        }),
      ),
      size,
    );
  }
  function fill(mirror: boolean) {
    const next = { ...paths };
    for (const key of missing) {
      const { i, j } = coordinates(key),
        other = paths[keyOf(j, i)];
      if (i === j) continue;
      if (mirror && other)
        next[key] = { ...structuredClone(other), name: key, origin: '对称复制 ' + other.name };
      if (!mirror) next[key] = { name: key, plane: model.referencePlane, kind: 'off', stages: [] };
    }
    update(next);
  }
  function cell(p: PathModel | undefined) {
    if (!p) return '缺失';
    if (p.kind === 'off') return '无耦合';
    if (view === '模型名') return p.name;
    if (view === '最大 τ') return Math.max(0, ...poles(p).map((x) => x.tau)).toPrecision(4) + ' s';
    if (view === '阶数') return p.kind + ' ×' + p.stages.length;
    return resistance(p).toPrecision(4) + ' K/W';
  }
  const contrib = result?.valid ? result.contributions : undefined;
  return (
    <section className="rcpaths">
      <div>
        <strong>
          {n} × {n} 独立 RC 矩阵　{n * n - missing.length}/{n * n} 已配置
        </strong>
        <button onClick={() => resize(n + 1)}>＋热源</button>
        <button onClick={() => resize(n - 1)}>−热源</button>
        <button onClick={() => resize(Number(prompt('热源数量 1–50', String(n))))}>设置数量</button>
        <button
          onClick={() => {
            try {
              library.push(list);
            } catch (e) {
              setMsg(String(e));
            }
          }}
        >
          从模型库合并
        </button>
        <button onClick={() => downloadJson(Object.values(paths), 'thermal-matrix')}>导出路径</button>
        <label>
          导入路径
          <input
            type="file"
            accept=".json"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              try {
                const mapped = mapPaths(JSON.parse(await f.text()), paths);
                update(mapped.paths, Math.max(n, mapped.size));
                setMsg('已合并路径');
              } catch (e) {
                setMsg(String(e));
              }
            }}
          />
        </label>
      </div>
      <div>
        行 = 测温位置，列 = 加热源。点击格子编辑，点击行名重命名。
        <select value={view} onChange={(e) => setView(e.target.value)}>
          {['热阻', '模型名', '阶数', '最大 τ'].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        {missing.length > 0 && (
          <>
            <button onClick={() => fill(true)}>对称补缺</button>
            <button
              onClick={() => {
                if (confirm('明确将所有缺失互热路径设为零？')) fill(false);
              }}
            >
              缺失互热设为无耦合
            </button>
          </>
        )}
      </div>
      <p>各格为独立阶跃响应，固定 R 即时生效。切换板卡前请导出工程；合并只更新同名路径。</p>
      <p className="text-amber-500">
        {msg}{' '}
        {missing.length ? '缺少 ' + missing.slice(0, 15).join('、') + (missing.length > 15 ? ' …' : '') : ''}{' '}
        {[...errors, ...warnings].slice(0, 8).join(' · ')}
      </p>
      <article>
        <table>
          <thead>
            <tr>
              <th>测温 ↓ / 热源 →</th>
              {ids.map((id) => (
                <th key={id}>{id}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ids.map((id, i) => (
              <tr key={id}>
                <td>
                  <button
                    onClick={() => {
                      const label = prompt('测点名称', model.padLabels[i]);
                      if (label)
                        update(
                          paths,
                          n,
                          model.padLabels.map((l, k) => (k === i ? label : l)),
                        );
                    }}
                  >
                    {id} {model.padLabels[i] !== id ? model.padLabels[i] : ''}
                  </button>
                </td>
                {ids.map((col, j) => {
                  const key = keyOf(i + 1, j + 1),
                    p = paths[key];
                  return (
                    <td key={col}>
                      <button
                        style={{
                          width: '100%',
                          background: !p
                            ? '#f59e0b26'
                            : p.kind === 'off'
                              ? '#8797aa20'
                              : i === j
                                ? '#0ea5e933'
                                : '#10b98124',
                          outline: key === edit ? '1px solid #06b6d4' : '',
                        }}
                        onClick={() => setEdit(key === edit ? '' : key)}
                      >
                        {key} · {p?.kind}
                        {p && p.kind !== 'off' && p.kind !== 'R' ? p.stages.length : ''}
                        <br />
                        {cell(p)}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </article>
      {edit && (
        <Editor
          key={edit + JSON.stringify(paths[edit])}
          id={edit}
          initial={paths[edit]}
          list={list}
          plane={model.referencePlane}
          save={(k, p) => {
            const next = { ...paths };
            if (p) next[k] = p;
            else delete next[k];
            update(next);
            setEdit('');
          }}
        />
      )}
      {contrib && (
        <>
          <p>末时刻{model.referencePlane === 'pad' ? '焊盘' : '结温'}温升贡献 (K) · 行为响应，列为热源</p>
          <article>
            <table>
              <thead>
                <tr>
                  <th>测点</th>
                  {ids.map((id) => (
                    <th key={id}>{id}</th>
                  ))}
                  <th>合计</th>
                </tr>
              </thead>
              <tbody>
                {contrib.map((row, i) => (
                  <tr key={i}>
                    <td>{ids[i]}</td>
                    {row.map((x, j) => (
                      <td
                        key={j}
                        style={{
                          background: 'rgba(245,158,11,' + Math.min(0.8, x / Math.max(0.001, ...row)) + ')',
                        }}
                      >
                        {x.toFixed(3)}
                      </td>
                    ))}
                    <td>{row.reduce((a, b) => a + b, 0).toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </article>
        </>
      )}
    </section>
  );
}

function Editor({
  id,
  initial,
  list,
  plane,
  save,
}: {
  id: string;
  initial?: PathModel;
  list: PathModel[];
  plane: PathModel['plane'];
  save: (id: string, p?: PathModel) => void;
}) {
  const { i, j } = coordinates(id);
  const [p, set] = useState<PathModel>(
    initial ?? { name: id, kind: 'Foster', plane, stages: [{ r: 1, c: 1 }] },
  );
  let error = '',
    preview = '';
  try {
    const terms = poles(p);
    preview = [0.001, 0.1, 1, 10, 100]
      .map(
        (t) =>
          t +
          's ' +
          terms.reduce((a, x) => a + x.r * (x.tau ? -Math.expm1(-t / x.tau) : 1), 0).toPrecision(4),
      )
      .join(' · ');
  } catch (e) {
    error = String(e);
  }
  const commit = (k: string) => save(k, { ...p, name: k, updated: new Date().toISOString() });
  return (
    <section className="rcpaths">
      <div>
        <strong>
          {id}　Q{j} → Q{i}
        </strong>
        <select
          value=""
          onChange={(e) => {
            if (e.target.value) set(structuredClone(list[+e.target.value]));
          }}
        >
          <option value="">选择库中模型</option>
          {list.map((m, k) => (
            <option key={k} value={k}>
              {m.name}
            </option>
          ))}
        </select>
        <select
          value={p.kind}
          onChange={(e) => {
            const kind = e.target.value as PathModel['kind'];
            const stages = p.stages.length ? p.stages : [{ r: 1, c: 1 }];
            set({ ...p, kind, stages: kind === 'off' ? [] : kind === 'R' ? stages.slice(0, 1) : stages });
          }}
        >
          {['Foster', 'Cauer', 'R', ...(i === j ? [] : ['off'])].map((k) => (
            <option key={k} value={k}>
              {k === 'off' ? '无耦合' : k}
            </option>
          ))}
        </select>
        <select value={p.plane} onChange={(e) => set({ ...p, plane: e.target.value as PathModel['plane'] })}>
          <option value="pad">焊盘</option>
          <option value="junction">结温</option>
        </select>
        {['Foster', 'Cauer'].includes(p.kind) && (
          <button onClick={() => set({ ...p, stages: [...p.stages, { r: 1, c: 1 }] })}>＋阶</button>
        )}
      </div>
      <div>
        {p.stages.map((s, k) => (
          <label key={k}>
            {k + 1}.{' '}
            {(['r', 'c'] as const).map((x) =>
              x === 'c' && p.kind === 'R' ? null : (
                <span key={x}>
                  {x === 'r' ? ' R(K/W) ' : ' C(J/K) '}
                  <input
                    type="number"
                    step="any"
                    value={s[x] || ''}
                    onChange={(e) =>
                      set({
                        ...p,
                        stages: p.stages.map((a, h) => (h === k ? { ...a, [x]: Number(e.target.value) } : a)),
                      })
                    }
                  />
                </span>
              ),
            )}
            {p.stages.length > 1 && (
              <button onClick={() => set({ ...p, stages: p.stages.filter((_, h) => h !== k) })}>−</button>
            )}
          </label>
        ))}
      </div>
      <p>
        {p.origin} {p.boundary}
      </p>
      <p>{error || 'Zθ (K/W)　' + preview}</p>
      <div>
        <button className="go" disabled={!!error} onClick={() => commit(id)}>
          保存路径
        </button>
        {i !== j && (
          <button disabled={!!error} onClick={() => commit(keyOf(j, i))}>
            复制到 {keyOf(j, i)}
          </button>
        )}
        <button onClick={() => save(id)}>清除此格</button>
      </div>
    </section>
  );
}
