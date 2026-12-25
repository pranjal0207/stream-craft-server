// In-memory ports plus a crash injector. Each port call is one "op"; the injector
// throws before op N (effect not applied) or after it (effect applied, ack lost).
export const makeWorld = () => {
  const w = { refs: new Set(["u1:v1"]), rows: new Set(["v1"]), objects: new Set(["u1/v1/video", "u1/v1/thumbnail"]), intents: new Map(), ops: 0, crashAt: null };
  const tick = async (fn) => {
    const i = w.ops++;
    await Promise.resolve(); // yield so concurrent callers interleave
    if (w.crashAt === i * 2) throw new Error(`crash before op ${i}`);
    const r = fn();
    if (w.crashAt === i * 2 + 1) throw new Error(`crash after op ${i}`);
    return r;
  };
  w.store = {
    hasRef: (u, v) => tick(() => w.refs.has(`${u}:${v}`)),
    removeRef: (u, v) => tick(() => void w.refs.delete(`${u}:${v}`)),
    deleteRow: (v) => tick(() => void w.rows.delete(v)),
  };
  w.objects_ = { deleteFolder: (p) => tick(() => { for (const k of [...w.objects]) if (k.startsWith(p + "/")) w.objects.delete(k); }) };
  w.intents_ = {
    begin: (i) => tick(() => (w.intents.has(i.videoId) ? false : (w.intents.set(i.videoId, i), true))),
    pending: () => tick(() => [...w.intents.values()]),
    finish: (v) => tick(() => void w.intents.delete(v)),
  };
  // Consistent = everything present or everything gone (and no leftover intent once done).
  w.orphans = () => {
    const s = { ref: w.refs.size > 0, row: w.rows.size > 0, bytes: w.objects.size > 0 };
    const n = Object.values(s).filter(Boolean).length;
    return n === 0 || n === 3 ? "none" : Object.entries(s).map(([k, v]) => `${k}:${v ? "Y" : "-"}`).join(" ");
  };
  w.state = () => JSON.stringify([[...w.refs], [...w.rows], [...w.objects], [...w.intents.keys()]]);
  return w;
};
