#!/usr/bin/env node
// Hozo §7.2 gate: manifest-bound fingerprint, append-only verdict history, and audit.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const GATE_DIR = 'attention/workspace/gates';
const SKIP = [/^attention\/workspace\/gates\//, /^attention\/workspace\/gates$/];
const norm = (p) => p.replaceAll('\\', '/').replace(/^\.\//, '');
const skip = (p) => SKIP.some(r => r.test(p));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const canonical = (v) => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : (v && typeof v === 'object') ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v);
const bodyFingerprint = (body) => sha256(Buffer.from(canonical(body)));
function failedRounds(hist) {
  const order = []; const by = new Map();
  for (const h of hist) { if (!by.has(h.fingerprint)) { by.set(h.fingerprint, []); order.push(h.fingerprint); } by.get(h.fingerprint).push(h); }
  let streak = 0;
  for (const f of order) { const g = by.get(f); if (g.some(h => h.verdict === 'FALSIFIED')) streak++; else if (g.some(h => h.kind === 'batch' && h.verdict === 'VERIFIED') && g.some(h => h.kind === 'delivery' && h.verdict === 'VERIFIED')) streak = 0; }
  return streak;
}
function manifestBody(m) { const { fingerprint, createdAt, ...body } = m; return body; }
function transcriptProblems(verdict, text, fp, gate, kind) {
  const out = [];
  const tag = (label) => { const m = text.match(new RegExp('^' + label + ':\\s*(.+)$', 'mi')); return m ? m[1].trim() : ''; };
  if (tag('GATE') !== gate) out.push('transcript GATE: line must match ' + gate);
  if (tag('KIND') !== kind) out.push('transcript KIND: line must match ' + kind);
  if (tag('FINGERPRINT').toLowerCase() !== String(fp).toLowerCase()) out.push('transcript FINGERPRINT: line must match manifest');
  const vl = text.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^VERDICT:\s*(VERIFIED|FALSIFIED)\s*$/.test(s)).map(s=>s.replace(/^VERDICT:\s*/,'').trim());
  if (vl.length !== 1 || vl[0] !== verdict) out.push('transcript verdict line must be exactly VERDICT: ' + verdict);
  if (verdict === 'VERIFIED') {
    const ev = text.match(/^EVIDENCE:([\s\S]*?)(?=^[A-Z_]+:|$)/m);
    if (!ev || !ev[1].trim()) out.push('VERIFIED transcript needs non-empty EVIDENCE');
    const fl = text.split(/\r?\n/).map(s=>s.trim().toLowerCase()).filter(s=>/^findings:/.test(s));
    if (fl.length !== 1 || fl[0] !== 'findings: none') out.push('VERIFIED transcript requires exactly one FINDINGS: none line');
    const ml = text.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^M10_AUDIT:/.test(s));
    if (ml.length !== 1 || ml[0] !== 'M10_AUDIT: none') out.push('VERIFIED transcript requires exactly one M10_AUDIT: none line');
  }
  return out;
}
function gatePath(root, gate) { if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(gate || '')) throw new Error('invalid gate id: ' + gate); const base = path.resolve(root, GATE_DIR); const p = path.resolve(base, gate); if (!p.startsWith(base + path.sep)) throw new Error('gate path escapes'); return p; }
function readJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }
function saveJson(p, value) { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(value, null, 2) + '\n', 'utf8'); }
function historyPath(root, gate) { return path.join(gatePath(root, gate), 'history.jsonl'); }
function readHistory(root, gate) { const p = historyPath(root, gate); if (!existsSync(p)) return []; return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((s, i) => { try { return JSON.parse(s); } catch { throw new Error('invalid history line ' + (i+1)); } }); }

export function makeFiles(root, paths) {
  return [...new Set(paths.map(norm))].filter(Boolean).sort().map(rel => {
    if (path.isAbsolute(rel) || rel.split('/').includes('..')) throw new Error('file outside root: ' + rel);
    try { const b = readFileSync(path.resolve(root, rel)); return { path: rel, sha256: sha256(b), size: b.length }; }
    catch (e) { if (e && e.code === 'ENOENT') return { path: rel, deleted: true, size: 0 }; throw e; }
  });
}
export function gitChanged(root) {
  try { execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' }); } catch { return null; }
  const out = new Set();
  for (const mode of ['--cached', '']) {
    const args = ['-C', root, 'diff', '--no-renames', '--name-only', '-z'];
    if (mode) args.push(mode);
    for (const p of execFileSync('git', args, { encoding: 'utf8' }).split('\0')) if (p) out.add(norm(p));
  }
  for (const p of execFileSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0')) if (p) out.add(norm(p));
  return [...out].filter(p => !skip(p)).sort();
}

export function evaluate(root, gate) {
  const dir = gatePath(root, gate); const mp = path.join(dir, 'manifest.json');
  if (!existsSync(mp)) return { gate, ok: false, errors: ['missing manifest'] };
  const errors = []; let m; try { m = readJson(mp); } catch { return { gate, ok: false, errors: ['manifest is not valid JSON'] }; }
  if (m.gate !== gate) errors.push('manifest gate mismatch');
  const { fingerprint } = m; if (bodyFingerprint(manifestBody(m)) !== fingerprint) errors.push('manifest fingerprint mismatch');
  let live; try { live = makeFiles(root, m.files.map(f => f.path)); } catch (e) { errors.push(String(e.message || e)); live = []; }
  if (live.length !== m.files.length) errors.push('manifest file count mismatch');
  for (let i=0;i<Math.min(live.length,m.files.length);i++) { if (canonical(live[i]) !== canonical(m.files[i])) { errors.push('manifest file metadata mismatch: ' + m.files[i].path); break; } }
  const changed = gitChanged(root);
  if (changed !== null) { const listed = new Set(m.files.map(f=>f.path)); const extra = changed.filter(p => !listed.has(p)); if (extra.length) errors.push('changed files not covered by manifest: ' + extra.slice(0,8).join(', ')); }
  let hist=[]; try { hist = readHistory(root, gate); } catch(e) { errors.push(String(e.message || e)); }
  const current = hist.filter(h => h.fingerprint === fingerprint);
  if (current.some(h => h.verdict === 'FALSIFIED')) errors.push('FALSIFIED record exists for this fingerprint; cannot pass without a new manifest/review');
  for (const kind of ['batch','delivery']) {
    const rs = hist.filter(h => h.kind === kind && h.fingerprint === fingerprint); const v = rs[rs.length-1];
    if (!v) { errors.push('missing ' + kind + ' verdict'); continue; }
    if (v.verdict !== 'VERIFIED') errors.push(kind + ' verdict is not VERIFIED');
    if (!v.reviewer) errors.push(kind + ' verdict missing reviewer');
    if (!v.evidence) errors.push(kind + ' verdict missing evidence');
    if (v.transcriptSha256 !== sha256(Buffer.from(String(v.transcript || '')))) errors.push(kind + ' transcript hash mismatch');
    for (const te of transcriptProblems(v.verdict, String(v.transcript || ''), fingerprint, gate, v.kind)) errors.push(kind + ' transcript: ' + te);
  }
  const b = hist.filter(h => h.kind==='batch' && h.fingerprint===fingerprint).pop(); const d = hist.filter(h => h.kind==='delivery' && h.fingerprint===fingerprint).pop();
  const rn = (s) => String(s || '').trim().toLowerCase();
  if (b && d) { if (rn(b.reviewer) === rn(d.reviewer)) errors.push('batch and delivery must use distinct fresh reviewers'); if (b.transcriptSha256 === d.transcriptSha256) errors.push('batch and delivery transcripts must differ'); }
  if (failedRounds(hist) >= 5) errors.push('5 consecutive FALSIFIED rounds: stop and present owner full analysis; no further pass record accepted');
  return { gate, ok: errors.length === 0, errors };
}

function loadIndex(root) { const p = path.join(root, GATE_DIR, 'index.json'); return existsSync(p) ? readJson(p).gates || [] : null; }
function addIndex(root, gate) { const p = path.join(root, GATE_DIR, 'index.json'); const gates = loadIndex(root) || []; if (!gates.includes(gate)) gates.push(gate); saveJson(p, { gates: gates.sort() }); }

function cmdManifest(opts) {
  const gate = opts.gate; if (!gate) throw new Error('--gate is required'); gatePath(process.cwd(), gate);
  const changed = opts.changed ? gitChanged(process.cwd()) : null; const listed = opts.changed ? [...(changed||[])] : [];
  for (const p of (opts.files || [])) listed.push(...p.split(',').map(s=>s.trim()).filter(Boolean));
  if (!listed.length) throw new Error('manifest needs --changed and/or --files');
  const files = makeFiles(process.cwd(), listed); const body = { schema:1, gate, files };
  const manifest = { ...body, createdAt: new Date().toISOString(), fingerprint: bodyFingerprint(body) };
  saveJson(path.join(gatePath(process.cwd(), gate), 'manifest.json'), manifest); addIndex(process.cwd(), gate);
  console.log('manifest ' + gate + ' files=' + files.length + ' fingerprint=' + manifest.fingerprint);
}

function cmdRecord(opts) {
  const gate = opts.gate; const kind = opts.kind; const verdict = opts.verdict;
  if (!gate || !kind || !verdict) throw new Error('record needs --gate --kind --verdict'); gatePath(process.cwd(), gate);
  if (!['batch','delivery'].includes(kind)) throw new Error('--kind must be batch or delivery');
  if (!['VERIFIED','FALSIFIED'].includes(verdict)) throw new Error('--verdict must be VERIFIED or FALSIFIED');
  const m = readJson(path.join(gatePath(process.cwd(), gate), 'manifest.json'));
  const live = makeFiles(process.cwd(), m.files.map(f => f.path)); const { fingerprint } = m;
  if (bodyFingerprint(manifestBody(m)) !== fingerprint || canonical(live) !== canonical(m.files)) throw new Error('manifest is stale or invalid: files changed after manifest');
  if (!opts.reviewer) throw new Error('--reviewer is required (fresh subagent identity)');
  if (!opts.evidence) throw new Error('--evidence is required');
  if (!opts.transcript) throw new Error('--transcript is required (saved raw reviewer output)');
  const transcript = readFileSync(path.resolve(process.cwd(), opts.transcript), 'utf8');
  const tp = transcriptProblems(verdict, transcript, fingerprint, gate, kind); if (tp.length) throw new Error(tp.join('; '));
  const hist = readHistory(process.cwd(), gate);
  if (verdict === 'VERIFIED' && hist.some(h => h.fingerprint === fingerprint && h.verdict === 'FALSIFIED')) throw new Error('FALSIFIED record for this fingerprint cannot be overwritten as VERIFIED; fix and make a new manifest');
  if (failedRounds(hist) >= 5) throw new Error('5 consecutive FALSIFIED rounds: owner analysis required before further review');
  const rec = { gate, kind, verdict, fingerprint, reviewer: opts.reviewer, reviewedAt: new Date().toISOString(), evidence: opts.evidence, transcript, transcriptSha256: sha256(Buffer.from(transcript)) };
  appendFileSync(historyPath(process.cwd(), gate), JSON.stringify(rec) + '\n', 'utf8');
  console.log('recorded ' + gate + ' ' + kind + ' ' + verdict + ' fp=' + fingerprint);
}

function cmdCheck(opts) { const gate = opts.gate; if (!gate) throw new Error('--gate is required'); const r = evaluate(process.cwd(), gate); if (r.ok) console.log('GATE ' + gate + ': VERIFIED (fingerprint-bound batch + delivery)'); else { console.error('GATE ' + gate + ': BLOCKED'); for (const e of r.errors) console.error('- ' + e); process.exitCode = 1; } }
function cmdAudit() {
  const root = process.cwd();
  const idx = loadIndex(root);
  if (!idx || !idx.length) { console.error('gate index is missing or empty; audit cannot pass without an explicit gate inventory'); process.exitCode = 1; return; }
  const ad = path.join(root, GATE_DIR);
  const actual = existsSync(ad) ? readdirSync(ad, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [];
  const all = [...new Set([...idx, ...actual])].sort();
  let bad = 0;
  for (const g of all) {
    if (!idx.includes(g)) { console.log('FAIL ' + g + ' :: gate directory is not listed in index'); bad++; continue; }
    const r = evaluate(root, g);
    console.log((r.ok ? 'PASS ' : 'FAIL ') + g + (r.ok ? '' : ' :: ' + r.errors.join('; ')));
    if (!r.ok) bad++;
  }
  if (bad) process.exitCode = 1;
}
function main() { const {positionals,values}=parseArgs({allowPositionals:true,options:{gate:{type:'string'},files:{type:'string',multiple:true},changed:{type:'boolean'},kind:{type:'string'},verdict:{type:'string'},reviewer:{type:'string'},evidence:{type:'string'},transcript:{type:'string'}}}); const c=positionals[0]; if(c==='manifest') return cmdManifest(values); if(c==='record') return cmdRecord(values); if(c==='check') return cmdCheck(values); if(c==='audit') return cmdAudit(); console.error('usage: acceptance-gate.mjs <manifest|record|check|audit> ...'); process.exitCode=2; }
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();