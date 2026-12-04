import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  ARCHITECTURE_DIAGRAMS,
  buildHubDocumentationBundle,
  RUNBOOK_INCIDENTS,
  USER_GUIDE_CHAPTERS,
} from './docsData';
import { ROADMAP_IDEAS } from './roadmapData';
import { PROD_COUNCIL_MEMBERS, THINK_TANK_ROUND_2_IDEAS } from './thinkTankRound2Data';

test('Think Tank Round 2 contains 30 unique production ideas with valid scoring and ranking', () => {
  assert.equal(THINK_TANK_ROUND_2_IDEAS.length, 30);
  assert.equal(PROD_COUNCIL_MEMBERS.length, 4);

  const ids = new Set<string>();
  const titles = new Set<string>();
  const r1Titles = new Set(ROADMAP_IDEAS.map((i) => i.title.toLowerCase()));
  const categories = new Set<string>();
  const efforts = new Set<string>();

  for (let idx = 0; idx < THINK_TANK_ROUND_2_IDEAS.length; idx++) {
    const idea = THINK_TANK_ROUND_2_IDEAS[idx];
    assert.equal(idea.rank, idx + 1);
    assert.match(idea.id, /^PROD-(0[1-9]|[12][0-9]|30)$/);
    assert.equal(ids.has(idea.id), false, `Duplicate ID: ${idea.id}`);
    assert.equal(titles.has(idea.title), false, `Duplicate title: ${idea.title}`);
    assert.equal(r1Titles.has(idea.title.toLowerCase()), false, `Collides with R1: ${idea.title}`);
    ids.add(idea.id);
    titles.add(idea.title);
    categories.add(idea.category);
    efforts.add(idea.effort);

    const expectedScore = Math.round((idea.importance * 0.6 + idea.feasibility * 0.4) * 100) / 100;
    assert.equal(idea.compositeScore, expectedScore);
    assert.ok(idea.importance >= 1 && idea.importance <= 10);
    assert.ok(idea.feasibility >= 1 && idea.feasibility <= 10);

    if (idx > 0) {
      const prev = THINK_TANK_ROUND_2_IDEAS[idx - 1];
      assert.ok(prev.compositeScore >= idea.compositeScore, 'Ideas must be sorted descending');
    }
  }

  assert.equal(categories.size, 6);
  assert.deepEqual([...efforts].sort(), ['L', 'M', 'S']);
});

test('Architecture documentation exposes 6 syntactically valid Mermaid diagrams', () => {
  assert.equal(ARCHITECTURE_DIAGRAMS.length, 6);
  const validStarters = ['flowchart ', 'sequenceDiagram', 'stateDiagram-v2', 'erDiagram'];

  for (const diag of ARCHITECTURE_DIAGRAMS) {
    const trimmed = diag.mermaid.trim();
    assert.ok(trimmed.length > 80, `Diagram ${diag.id} is unexpectedly short`);
    assert.ok(
      validStarters.some((prefix) => trimmed.startsWith(prefix)),
      `Diagram ${diag.id} has unexpected Mermaid header`,
    );
    assert.ok(diag.keyTakeaways.length >= 2, `Diagram ${diag.id} should list key takeaways`);
  }
});

test('Runbook and User Guide datasets cover all operational incidents and core workflows', () => {
  const bundle = buildHubDocumentationBundle();
  assert.equal(bundle.markdownFiles.length, 4);
  assert.equal(RUNBOOK_INCIDENTS.length, 8);
  assert.equal(USER_GUIDE_CHAPTERS.length, 5);

  const incIds = RUNBOOK_INCIDENTS.map((i) => i.id);
  assert.deepEqual(incIds, [
    'INC-01',
    'INC-02',
    'INC-03',
    'INC-04',
    'INC-05',
    'INC-06',
    'INC-07',
    'INC-08',
  ]);

  const guideText = JSON.stringify(USER_GUIDE_CHAPTERS).toLowerCase();
  assert.ok(guideText.includes('srt'));
  assert.ok(guideText.includes('microsandbox'));
  assert.ok(guideText.includes('dag'));
  assert.ok(guideText.includes('a2a'));
  assert.ok(guideText.includes('mcp app'));
});

test('All four Markdown documentation deliverables exist and contain expected structure', () => {
  const root = process.cwd();
  const files = [
    'docs/THINK_TANK_ROUND_2.md',
    'docs/ARCHITECTURE.md',
    'docs/RUNBOOK.md',
    'docs/USER_GUIDE.md',
  ];

  for (const rel of files) {
    const abs = path.resolve(root, rel);
    assert.equal(existsSync(abs), true, `Missing deliverable: ${rel}`);
    const content = readFileSync(abs, 'utf8');
    assert.ok(content.length > 1500, `Deliverable ${rel} looks incomplete`);
  }

  const archMd = readFileSync(path.resolve(root, 'docs/ARCHITECTURE.md'), 'utf8');
  const mermaidBlocks = archMd.match(/```mermaid/g) ?? [];
  assert.equal(mermaidBlocks.length, 6, 'ARCHITECTURE.md must contain all 6 Mermaid diagrams');

  const ttMd = readFileSync(path.resolve(root, 'docs/THINK_TANK_ROUND_2.md'), 'utf8');
  for (let i = 1; i <= 30; i++) {
    const id = `PROD-${String(i).padStart(2, '0')}`;
    assert.ok(ttMd.includes(id), `THINK_TANK_ROUND_2.md is missing ${id}`);
  }

  const rbMd = readFileSync(path.resolve(root, 'docs/RUNBOOK.md'), 'utf8');
  for (let i = 1; i <= 8; i++) {
    assert.ok(rbMd.includes(`INC-0${i}`), `RUNBOOK.md is missing INC-0${i}`);
  }
});
