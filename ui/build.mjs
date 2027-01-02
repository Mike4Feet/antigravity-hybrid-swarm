#!/usr/bin/env node
/**
 * Builds self-contained single-file `ui/config.html` from `ui/src/app.js`.
 * End users do NOT need to run this script or install npm packages; the compiled
 * `ui/config.html` is committed directly to the plugin repository.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(__dirname, 'src', 'app.js');
const OUT_HTML = path.join(__dirname, 'config.html');

const require = createRequire(
  process.env.BUILD_NODE_MODULES
    ? path.join(process.env.BUILD_NODE_MODULES, '_resolve.js')
    : import.meta.url
);
const { buildSync } = require('esbuild');

const nodePaths = process.env.BUILD_NODE_MODULES ? [process.env.BUILD_NODE_MODULES] : [];
const bundled = buildSync({
  entryPoints: [ENTRY],
  bundle: true,
  format: 'iife',
  minify: true,
  write: false,
  target: ['es2022'],
  nodePaths,
});

const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const css = `
:root {
  --bg-1: var(--color-background-primary, #141519);
  --bg-2: var(--color-background-secondary, #1c1e24);
  --bg-3: var(--color-background-tertiary, #252831);
  --fg-1: var(--color-text-primary, #eceef4);
  --fg-2: var(--color-text-secondary, #a2a8b8);
  --fg-3: var(--color-text-tertiary, #737a8c);
  --border-1: var(--color-border-primary, rgba(255,255,255,0.10));
  --border-2: var(--color-border-secondary, rgba(255,255,255,0.18));
  --accent: var(--color-text-info, #60a5fa);
  --accent-bg: var(--color-background-info, rgba(59,130,246,0.14));
  --ok: var(--color-text-success, #34d399);
  --ok-bg: var(--color-background-success, rgba(16,185,129,0.14));
  --warn: var(--color-text-warning, #fbbf24);
  --warn-bg: var(--color-background-warning, rgba(245,158,11,0.14));
  --danger: var(--color-text-danger, #f87171);
  --danger-bg: var(--color-background-danger, rgba(239,68,68,0.14));
  --phase-design: #818cf8;
  --phase-dev: #34d399;
  --phase-verify: #38bdf8;
  --phase-review: #fbbf24;
  --phase-ops: #94a3b8;
  --popover-bg: #1e212b;
  --popover-border: rgba(255,255,255,0.22);
  --popover-shadow: 0 12px 32px rgba(0,0,0,0.68);
  --popover-fg: #f3f5fa;
  --popover-muted: #c8cedc;
  --popover-code-bg: #12141b;
  --drawer-bg: #16181f;
  --radius: 10px;
  --font: var(--font-sans, "Segoe UI", system-ui, -apple-system, sans-serif);
  --mono: ui-monospace, "Cascadia Code", Consolas, monospace;
}

:root[data-theme="light"] {
  --popover-bg: #ffffff;
  --popover-border: rgba(15,23,42,0.18);
  --popover-shadow: 0 12px 30px rgba(15,23,42,0.18);
  --popover-fg: #0f172a;
  --popover-muted: #334155;
  --popover-code-bg: #f1f5f9;
  --drawer-bg: #ffffff;
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-1);
  color: var(--fg-1);
  font-family: var(--font);
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

.shell { min-height: 100vh; display: flex; flex-direction: column; }

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--border-1);
}

.brand { display: flex; align-items: center; gap: 10px; }
.brand-logo {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: linear-gradient(135deg, #6366f1, #0ea5e9);
  color: #fff;
  font-weight: 700;
  font-size: 12px;
  display: grid;
  place-items: center;
  letter-spacing: 0.5px;
}
.brand-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.brand-title { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
.brand-sub { font-size: 11.5px; color: var(--fg-2); }
.file-chip {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  font-family: var(--mono);
}
.file-chip.live { background: var(--ok-bg); color: var(--ok); }
.file-chip.new { background: var(--warn-bg); color: var(--warn); }

.tabs {
  display: inline-flex;
  background: var(--bg-2);
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--border-1);
  gap: 2px;
}
.tab-btn {
  border: none;
  background: transparent;
  color: var(--fg-2);
  padding: 6px 12px;
  border-radius: 7px;
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tab-btn:hover { color: var(--fg-1); }
.tab-btn.active {
  background: var(--bg-3);
  color: var(--fg-1);
  box-shadow: 0 1px 2px rgba(0,0,0,0.18);
}
.tab-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-1);
  color: var(--fg-2);
}

.topbar-actions { display: flex; align-items: center; gap: 8px; }
.unsaved-dot { font-size: 11.5px; color: var(--warn); font-weight: 600; }
.saved-tag { font-size: 11.5px; color: var(--fg-3); }

.btn {
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 7px 13px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary { background: #4f46e5; color: #fff; }
.btn-primary:hover:not(:disabled) { background: #4338ca; }
.btn-secondary { background: var(--bg-2); color: var(--fg-1); border-color: var(--border-2); }
.btn-secondary:hover:not(:disabled) { background: var(--bg-3); }
.btn-danger-ghost { background: transparent; color: var(--danger); border-color: var(--border-1); }
.btn-danger-ghost:hover:not(:disabled) { background: var(--danger-bg); }
.btn-ghost-sm {
  background: transparent;
  border: 1px solid var(--border-1);
  color: var(--fg-2);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  cursor: pointer;
}
.btn-ghost-sm:hover { color: var(--fg-1); border-color: var(--border-2); }

.main {
  flex: 1;
  max-width: 1180px;
  width: 100%;
  margin: 0 auto;
  padding: 16px 18px 44px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.loading-box {
  padding: 48px;
  text-align: center;
  color: var(--fg-2);
  background: var(--bg-2);
  border: 1px solid var(--border-1);
  border-radius: var(--radius);
}

.banner {
  padding: 10px 14px;
  border-radius: var(--radius);
  font-size: 12px;
  border: 1px solid var(--border-1);
}
.banner ul { margin: 5px 0 0; padding-left: 18px; }
.banner code { font-family: var(--mono); font-size: 11.5px; }
.banner-info { background: var(--accent-bg); border-color: var(--accent); color: var(--fg-1); }
.banner-danger { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }

.env-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--radius);
  background: var(--bg-2);
  border: 1px solid var(--border-1);
}
.env-strip-left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.env-title { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 700; color: var(--fg-2); margin-right: 4px; }
.env-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-3);
  border: 1px solid var(--border-1);
}
.env-pill .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
.env-pill.miss .dot { background: var(--fg-3); }
.env-pill .muted { color: var(--fg-3); }

.continuity-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 14px;
  border-radius: var(--radius);
  background: var(--bg-2);
  border: 1px solid var(--border-1);
}
.continuity-left { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.field-label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: var(--fg-2); }
.seg-group {
  display: inline-flex;
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  border-radius: 7px;
  padding: 2px;
}
.seg-btn {
  border: none;
  background: transparent;
  color: var(--fg-2);
  padding: 4px 10px;
  border-radius: 5px;
  font-size: 12px;
  cursor: pointer;
}
.seg-btn.active { background: var(--bg-3); color: var(--fg-1); font-weight: 600; }
.inline-num { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--fg-2); }
.inline-num input {
  width: 64px;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid var(--border-2);
  background: var(--bg-1);
  color: var(--fg-1);
  font-size: 12px;
}
.inline-num input.num-wide { width: 82px; }

.phases-wrap { display: flex; flex-direction: column; gap: 14px; }
.phase-section {
  background: var(--bg-2);
  border: 1px solid var(--border-1);
  border-radius: var(--radius);
  overflow: hidden;
}
.phase-header {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--border-1);
  background: var(--bg-3);
}
.phase-bar { width: 4px; height: 14px; border-radius: 3px; }
.phase-header h3 { margin: 0; font-size: 12.5px; font-weight: 700; }
.phase-count { font-size: 11px; color: var(--fg-3); margin-left: auto; }

.task-list { display: flex; flex-direction: column; }
.task-row {
  display: grid;
  grid-template-columns: minmax(195px, 245px) 1fr auto;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--border-1);
}
.task-row:last-child { border-bottom: none; }

@media (max-width: 820px) {
  .task-row { grid-template-columns: 1fr; align-items: flex-start; }
  .task-opts { justify-content: flex-start !important; }
}

.task-title-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.task-name { font-weight: 700; font-size: 13px; }
.task-id {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-3);
  background: var(--bg-1);
  padding: 1px 5px;
  border-radius: 4px;
}
.task-desc { font-size: 11.5px; color: var(--fg-2); margin-top: 2px; }
.rule-pill {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
}
.rule-pill.native { background: rgba(129,140,248,0.18); color: #a5b4fc; }
.rule-pill.ext { background: var(--accent-bg); color: var(--accent); }

.task-chain { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.primary-select-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--bg-1);
  border: 1px solid var(--border-2);
  border-radius: 8px;
  padding: 2px 8px;
}
.backend-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.select-primary, .select-compact, .select-mini {
  background: var(--bg-1);
  color: var(--fg-1);
  border: none;
  font-size: 12px;
  outline: none;
  cursor: pointer;
}
.select-primary { padding: 4px 2px; max-width: 245px; }
.select-compact {
  border: 1px solid var(--accent);
  border-radius: 7px;
  padding: 4px 8px;
  max-width: 215px;
}
.select-mini {
  border: 1px solid var(--border-2);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 11.5px;
}

.chain-arrow { color: var(--fg-3); font-weight: 700; font-size: 12px; }
.backup-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 7px;
  border-radius: 7px;
  font-size: 11.5px;
  border: 1px solid var(--border-2);
  background: var(--bg-3);
}
.backup-rank { font-size: 10px; font-weight: 700; color: var(--fg-3); }
.chip-model { color: var(--fg-2); font-size: 11px; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip-move, .chip-x {
  border: none;
  background: transparent;
  color: var(--fg-3);
  cursor: pointer;
  font-size: 12.5px;
  line-height: 1;
  padding: 0 2px;
}
.chip-move:hover { color: var(--accent); }
.chip-x:hover { color: var(--danger); }

.btn-add-backup {
  border: 1px dashed var(--border-2);
  background: transparent;
  color: var(--fg-2);
  border-radius: 7px;
  padding: 4px 9px;
  font-size: 11.5px;
  cursor: pointer;
}
.btn-add-backup:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.btn-add-backup:disabled { opacity: 0.4; cursor: not-allowed; }

.rule-lock-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--fg-3);
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  padding: 3px 8px;
  border-radius: 999px;
}

.task-opts { display: flex; align-items: center; justify-content: flex-end; gap: 7px; flex-wrap: wrap; }
.mini-field { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--fg-3); }
.input-suffix {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  background: var(--bg-1);
  border: 1px solid var(--border-2);
  border-radius: 6px;
  padding: 2px 6px;
}
.input-suffix input {
  width: 50px;
  border: none;
  background: transparent;
  color: var(--fg-1);
  font-size: 11.5px;
  outline: none;
}
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  color: var(--fg-2);
}
.status-badge.warn { background: var(--warn-bg); border-color: transparent; color: var(--warn); }
.status-badge.lock { color: var(--fg-2); }
.muted-note { font-size: 11px; color: var(--fg-3); }

/* Hover & clickable ? help icons & guaranteed-opaque top-layer tooltip */
.help-dot {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid var(--border-2);
  background: transparent;
  color: var(--fg-3);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  cursor: help;
  flex-shrink: 0;
  transition: color 0.12s, border-color 0.12s, background 0.12s;
}
.help-dot:hover, .help-dot.active {
  color: var(--accent);
  border-color: var(--accent);
  background: var(--accent-bg);
}
#help-popover-slot {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 9999;
}
.help-popover {
  position: fixed;
  z-index: 9999;
  isolation: isolate;
  pointer-events: auto;
  width: min(310px, calc(100vw - 20px));
  background: var(--popover-bg);
  border: 1px solid var(--popover-border);
  border-radius: 9px;
  padding: 10px 12px;
  box-shadow: var(--popover-shadow);
  font-size: 12px;
  line-height: 1.55;
  color: var(--popover-muted);
}
.help-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  color: var(--popover-fg);
  font-size: 12.5px;
}
.help-popover-body code {
  font-family: var(--mono);
  font-size: 11px;
  background: var(--popover-code-bg);
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--popover-fg);
}
.label-with-help { display: inline-flex; align-items: center; gap: 5px; }
.json-title-row { display: inline-flex; align-items: center; gap: 7px; }

/* Backend Colors */
.tag { font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px; }
.tag-native { background: rgba(129,140,248,0.16); color: #a5b4fc; }
.backend-dot.tag-native { background: #818cf8; }
.tag-codex { background: rgba(52,211,153,0.15); color: #6ee7b7; }
.backend-dot.tag-codex { background: #34d399; }
.tag-agy { background: rgba(56,189,248,0.15); color: #7dd3fc; }
.backend-dot.tag-agy { background: #38bdf8; }
.tag-claude { background: rgba(251,146,60,0.16); color: #fdba74; }
.backend-dot.tag-claude { background: #fb923c; }

/* Agents Tab */
.agents-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.filter-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.filter-pill {
  border: 1px solid var(--border-1);
  background: var(--bg-2);
  color: var(--fg-2);
  padding: 5px 11px;
  border-radius: 999px;
  font-size: 12px;
  cursor: pointer;
}
.filter-pill.active { background: var(--accent-bg); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.agent-group-body { padding: 12px 14px; }
.agent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(275px, 1fr));
  gap: 11px;
}
.agent-card {
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  border-radius: var(--radius);
  padding: 12px 13px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: border-color 0.15s, transform 0.12s;
}
.agent-card:hover { border-color: var(--border-2); transform: translateY(-1px); }
.agent-card.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.agent-card-top { display: flex; justify-content: space-between; gap: 8px; align-items: flex-start; }
.agent-id-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.agent-id { font-weight: 700; font-size: 14px; font-family: var(--mono); }
.agent-model { font-size: 12px; color: var(--fg-2); margin-top: 3px; word-break: break-all; }
.icon-btn {
  border: 1px solid var(--border-1);
  background: var(--bg-3);
  color: var(--fg-2);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11px;
  cursor: pointer;
}
.icon-btn:hover { color: var(--fg-1); border-color: var(--border-2); }
.attr-row { display: flex; flex-wrap: wrap; gap: 5px; }
.attr-pill { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: var(--bg-3); color: var(--fg-2); }
.attr-pill.good { background: var(--ok-bg); color: var(--ok); }
.attr-pill.warn { background: var(--warn-bg); color: var(--warn); }
.agent-card-foot { border-top: 1px solid var(--border-1); padding-top: 8px; }
.usage-text { font-size: 11px; color: var(--fg-3); }

/* Workflows Tab */
.wf-guide-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: var(--radius);
  background: var(--bg-2);
  border: 1px solid var(--border-1);
}
.wf-guide-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 9px;
}
.wf-guide-item {
  font-size: 11.5px;
  color: var(--fg-2);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.wf-guide-item code {
  font-family: var(--mono);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  color: var(--accent);
}
.wf-guide-sep { color: var(--border-2); }
.wf-guide-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.wf-cat-tag {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  border-radius: 5px;
  padding: 1px 7px;
  cursor: pointer;
}
.wf-cat-tag:hover { border-color: var(--accent); background: var(--accent-bg); }

.wf-list { display: flex; flex-direction: column; }
.wf-empty { padding: 18px 14px; color: var(--fg-3); font-size: 12px; }
.wf-row {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-1);
  display: flex;
  flex-direction: column;
  gap: 7px;
  transition: opacity 0.15s;
}
.wf-row:last-child { border-bottom: none; }
.wf-row.is-disabled { opacity: 0.55; }

.wf-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.wf-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.wf-enable-toggle {
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
.wf-enable-toggle input { margin: 0; cursor: pointer; accent-color: #4f46e5; }
.tier-badge {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 5px;
  font-family: var(--mono);
}
.tier-s { background: rgba(52,211,153,0.16); color: #34d399; }
.tier-m { background: rgba(56,189,248,0.16); color: #38bdf8; }
.tier-l { background: rgba(129,140,248,0.18); color: #a5b4fc; }
.tier-custom { background: rgba(251,191,36,0.16); color: #fbbf24; }

.wf-name { font-weight: 700; font-size: 13px; color: var(--fg-1); }
.wf-tag-chip {
  font-family: var(--mono);
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border-2);
  background: var(--bg-1);
  color: var(--fg-2);
  cursor: pointer;
}
.wf-tag-chip:hover { border-color: var(--accent); color: var(--accent); }
.wf-tag-chip.adaptive {
  border-style: dashed;
  color: var(--fg-3);
}
.wf-tag-chip.adaptive:hover { border-color: var(--ok); color: var(--ok); }

.wf-when {
  font-size: 11.5px;
  color: var(--fg-3);
  padding-left: 22px;
}

.wf-pipeline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding-left: 22px;
}
@media (max-width: 720px) {
  .wf-when, .wf-pipeline { padding-left: 0; }
}
.wf-arrow { color: var(--fg-3); font-size: 11px; user-select: none; }
.wf-divider {
  width: 1px;
  height: 16px;
  background: var(--border-2);
  margin: 0 4px;
}

.wf-stage-chip {
  display: inline-flex;
  align-items: center;
  border-radius: 7px;
  border: 1px solid var(--border-1);
  background: var(--bg-1);
  overflow: hidden;
  font-size: 11.5px;
}
.wf-stage-chip.on {
  border-color: rgba(52,211,153,0.45);
  background: var(--ok-bg);
}
.wf-stage-chip.cond {
  border-color: rgba(96,165,250,0.45);
  background: var(--accent-bg);
}
.wf-stage-chip.off {
  opacity: 0.65;
}
.wf-stage-chip.locked {
  opacity: 0.38;
}

.wf-stage-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: none;
  background: transparent;
  color: var(--fg-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.wf-stage-chip.on .wf-stage-btn { color: var(--fg-1); }
.wf-stage-btn:disabled { cursor: not-allowed; }
.wf-stage-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fg-3);
}
.wf-stage-chip.on .wf-stage-dot { background: var(--ok); }

.wf-limit-select {
  border: none;
  border-left: 1px solid var(--border-2);
  background: rgba(0,0,0,0.18);
  color: var(--fg-1);
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 700;
  padding: 3px 4px;
  outline: none;
  cursor: pointer;
}
:root[data-theme="light"] .wf-limit-select {
  background: rgba(15,23,42,0.06);
}

.wf-triage-label {
  padding: 3px 4px 3px 8px;
  font-weight: 600;
  color: var(--fg-2);
}
.wf-stage-chip.on .wf-triage-label,
.wf-stage-chip.cond .wf-triage-label {
  color: var(--fg-1);
}
.wf-triage-select {
  border: none;
  border-left: 1px solid var(--border-1);
  background: transparent;
  color: var(--fg-1);
  font-size: 11.5px;
  font-weight: 600;
  padding: 3px 5px;
  outline: none;
  cursor: pointer;
}
.wf-triage-select option,
.wf-limit-select option {
  background: var(--bg-2);
  color: var(--fg-1);
}
.wf-drawer-stages {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 12px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-1);
  border: 1px solid var(--border-1);
}
.wf-drawer-stages .toggle-row.is-locked {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Drawer */
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(0,0,0,0.45);
  display: flex;
  justify-content: flex-end;
}
.drawer {
  width: min(470px, 100vw);
  height: 100%;
  background: var(--drawer-bg);
  border-left: 1px solid var(--border-2);
  display: flex;
  flex-direction: column;
  box-shadow: -8px 0 30px rgba(0,0,0,0.35);
}
.drawer-head {
  padding: 15px 18px;
  border-bottom: 1px solid var(--border-1);
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.drawer-head h3 { margin: 0; font-size: 15px; }
.drawer-body { flex: 1; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
.drawer-foot {
  padding: 12px 18px;
  border-top: 1px solid var(--border-1);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}
.drawer-foot-right { display: flex; gap: 8px; }

.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.form-field { display: flex; flex-direction: column; gap: 5px; }
.form-field.full, .toggle-list.full, .warn-box.full { grid-column: 1 / -1; }
.form-field > span { font-size: 11.5px; font-weight: 600; color: var(--fg-2); }
.form-field input, .form-field select {
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--border-2);
  background: var(--bg-2);
  color: var(--fg-1);
  font-size: 12.5px;
  outline: none;
}
.form-field input:focus, .form-field select:focus { border-color: var(--accent); }
.key-input-wrap { display: flex; gap: 6px; }
.key-input-wrap input { flex: 1; }

.warn-box {
  background: var(--warn-bg);
  border: 1px solid var(--warn);
  color: var(--warn);
  border-radius: 8px;
  padding: 8px 11px;
  font-size: 11.5px;
}
.warn-box code { font-family: var(--mono); }

.toggle-list { display: flex; flex-direction: column; gap: 7px; }
.toggle-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-2);
  border: 1px solid var(--border-1);
  cursor: pointer;
}
.toggle-row input { margin: 0; }
.toggle-label { font-size: 12px; font-weight: 600; color: var(--fg-1); flex: 1; }

.issue-box {
  background: var(--danger-bg);
  border: 1px solid var(--danger);
  color: var(--danger);
  border-radius: 8px;
  padding: 9px 12px;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* JSON Tab */
.json-panel {
  background: var(--bg-2);
  border: 1px solid var(--border-1);
  border-radius: var(--radius);
  overflow: hidden;
}
.json-head {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-1);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}
.json-head h3 { margin: 0 0 2px; font-size: 13.5px; }
.json-head-actions { display: flex; gap: 8px; }
.json-code {
  margin: 0;
  padding: 14px;
  overflow: auto;
  max-height: 68vh;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.5;
  background: var(--bg-1);
}
.jk { color: #7dd3fc; }
.js { color: #86efac; }
.jb { color: #fbbf24; }
.jd { color: #c4b5fd; }
.jn { color: #f87171; }

/* Help Tab */
.help-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
@media (max-width: 820px) {
  .help-grid { grid-template-columns: 1fr; }
}
.help-card {
  background: var(--bg-2);
  border: 1px solid var(--border-1);
  border-radius: var(--radius);
  padding: 15px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.help-card.full { grid-column: 1 / -1; }
.help-card h3 { margin: 0; font-size: 14px; }
.help-card p { margin: 0; color: var(--fg-2); font-size: 12.5px; }
.help-card code {
  font-family: var(--mono);
  font-size: 11.5px;
  background: var(--bg-1);
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--fg-1);
}
.help-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 7px; color: var(--fg-2); font-size: 12.5px; }
.help-list strong { color: var(--fg-1); }

.cmd-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; }
.cmd-card {
  background: var(--bg-1);
  border: 1px solid var(--border-1);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cmd-card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; }
.cmd-code {
  margin: 0;
  padding: 7px 9px;
  border-radius: 6px;
  background: var(--bg-2);
  font-family: var(--mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--fg-1);
}
.cmd-desc { font-size: 11px; color: var(--fg-3); }

.help-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.help-table th, .help-table td {
  text-align: left;
  padding: 7px 8px;
  border-bottom: 1px solid var(--border-1);
  vertical-align: top;
}
.help-table th { color: var(--fg-2); font-weight: 600; background: var(--bg-3); }
.help-table td { color: var(--fg-2); }
.help-table tr:last-child td { border-bottom: none; }

.empty-state {
  grid-column: 1 / -1;
  text-align: center;
  padding: 36px;
  color: var(--fg-3);
  background: var(--bg-2);
  border: 1px dashed var(--border-2);
  border-radius: var(--radius);
}

#toast-slot { position: fixed; bottom: 18px; right: 18px; z-index: 9998; }
.toast {
  padding: 9px 14px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 600;
  box-shadow: var(--popover-shadow);
  border: 1px solid var(--popover-border);
  background: var(--popover-bg);
  color: var(--popover-fg);
}
.toast-success { border-color: var(--ok); }
.toast-info { border-color: var(--accent); }
.toast-error { border-color: var(--danger); color: var(--danger); }
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Hybrid Swarm 配置面板</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script>${jsCode}</script>
</body>
</html>
`;

fs.writeFileSync(OUT_HTML, html, 'utf8');
console.log(`Built ${OUT_HTML} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`);
