// TH01 CRM nightly logical backup: all public tables (JSON lines) + storage objects.
// Runs as root via th01-crm-backup.timer. Reads Supabase creds from /etc/th01-crm/env.
import { mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";

const env = Object.fromEntries(readFileSync("/etc/th01-crm/env", "utf8").split("\n")
  .filter(l => l.includes("=") && !l.startsWith("#")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const URL_ = env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, ""), KEY = env.SUPABASE_SERVICE_ROLE_KEY;
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const ROOT = "/var/backups/th01-crm";
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const work = join(ROOT, `tmp-${stamp}`);
mkdirSync(join(work, "tables"), { recursive: true }); mkdirSync(join(work, "storage"), { recursive: true });

async function j(path, opts = {}) {
  const r = await fetch(URL_ + path, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
}
const summary = { started: new Date().toISOString(), tables: {}, storage: {}, errors: [] };

const spec = await (await j("/rest/v1/", { headers: { Accept: "application/openapi+json" } })).json();
const tables = Object.keys(spec.definitions || {}).sort();
for (const t of tables) {
  try {
    const lines = []; const PAGE = 1000;
    for (let off = 0; ; off += PAGE) {
      const rows = await (await j(`/rest/v1/${encodeURIComponent(t)}?select=*`, { headers: { "Range-Unit": "items", Range: `${off}-${off + PAGE - 1}` } })).json();
      for (const row of rows) lines.push(JSON.stringify(row));
      if (rows.length < PAGE) break;
    }
    writeFileSync(join(work, "tables", `${t}.jsonl`), lines.join("\n"));
    summary.tables[t] = lines.length;
  } catch (e) { summary.errors.push(`table ${t}: ${e.message}`); }
}

async function listAll(bucket, prefix = "") {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const items = await (await j(`/storage/v1/object/list/${bucket}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: "name", order: "asc" } }) })).json();
    for (const it of items) {
      const p = prefix ? `${prefix}/${it.name}` : it.name;
      if (it.id === null || it.id === undefined) out.push(...await listAll(bucket, p)); else out.push(p);
    }
    if (items.length < 1000) break;
  }
  return out;
}
try {
  const buckets = await (await j("/storage/v1/bucket")).json();
  for (const b of buckets) {
    let n = 0;
    for (const p of await listAll(b.id)) {
      try {
        const buf = Buffer.from(await (await j(`/storage/v1/object/${b.id}/${p.split("/").map(encodeURIComponent).join("/")}`)).arrayBuffer());
        const f = join(work, "storage", b.id, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, buf); n++;
      } catch (e) { summary.errors.push(`object ${b.id}/${p}: ${e.message}`); }
    }
    summary.storage[b.id] = n;
  }
} catch (e) { summary.errors.push(`storage: ${e.message}`); }

// server config (secrets included -> archive is root-only)
mkdirSync(join(work, "config"), { recursive: true });
for (const f of ["/etc/th01-crm/env", "/etc/caddy/Caddyfile"]) { try { copyFileSync(f, join(work, "config", f.replaceAll("/", "_"))); } catch {} }
summary.finished = new Date().toISOString();
writeFileSync(join(work, "summary.json"), JSON.stringify(summary, null, 2));

const daily = join(ROOT, "daily"), weekly = join(ROOT, "weekly");
mkdirSync(daily, { recursive: true, mode: 0o700 }); mkdirSync(weekly, { recursive: true, mode: 0o700 });
const archive = join(daily, `th01-crm-${stamp}.tar.gz`);
execFileSync("tar", ["-czf", archive, "-C", work, "."]); rmSync(work, { recursive: true, force: true });
if (new Date().getUTCDay() === 0) copyFileSync(archive, join(weekly, `th01-crm-${stamp}.tar.gz`));
const prune = (dir, keep) => readdirSync(dir).filter(f => f.endsWith(".tar.gz")).sort().reverse().slice(keep).forEach(f => rmSync(join(dir, f)));
prune(daily, 7); prune(weekly, 4);
const tot = Object.values(summary.tables).reduce((a, b) => a + b, 0);
console.log(`backup ok: ${archive} (${statSync(archive).size} bytes), ${tables.length} tables, ${tot} rows, storage ${JSON.stringify(summary.storage)}, errors ${summary.errors.length}`);
if (summary.errors.length) { console.error(summary.errors.slice(0, 10).join("\n")); process.exitCode = 1; }
