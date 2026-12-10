// Pure layout functions shared by the page and the Node tests. No DOM here.

export const NODE_WIDTH = 200;
export const COLUMN_GAP = 80;
export const ROW_GAP = 16;
export const HEADER_H = 44;
export const STAGE_H = 14;
export const JOB_H = 16;
export const STUB_H = 44;
const EDGE_TARGET_Y = 20;

const jobCount = (node) => node.stages.reduce((n, s) => n + s.jobs.length, 0);

export function nodeHeight(node) {
  if (node.kind !== 'pipeline') return STUB_H;
  return HEADER_H + node.stages.length * STAGE_H + jobCount(node) * JOB_H + 8;
}

// Vertical middle of the row of the job that points at children[childIndex].
function triggerRowY(node, childIndex) {
  let y = HEADER_H;
  for (const stage of node.stages) {
    y += STAGE_H;
    for (const job of stage.jobs) {
      if (job.childIndex === childIndex) return y + JOB_H / 2;
      y += JOB_H;
    }
  }
  return null;
}

export function layoutChain(root) {
  const boxes = [];
  const edges = [];
  const columnY = [];

  const place = (node, depth, minY) => {
    const h = nodeHeight(node);
    const y = Math.max(columnY[depth] ?? 0, minY);
    const box = { node, depth, x: depth * (NODE_WIDTH + COLUMN_GAP), y, w: NODE_WIDTH, h };
    columnY[depth] = y + h + ROW_GAP;
    boxes.push(box);
    node.children.forEach((child, i) => {
      const childBox = place(child, depth + 1, y);
      const rowY = node.kind === 'pipeline' ? triggerRowY(node, i) : null;
      edges.push({
        x1: box.x + NODE_WIDTH,
        y1: box.y + (rowY ?? h / 2),
        x2: childBox.x,
        y2: childBox.y + EDGE_TARGET_Y,
        dashed: child.kind === 'stub',
      });
    });
    return box;
  };

  place(root, 0, 0);
  const width = Math.max(...boxes.map((b) => b.x + b.w));
  const height = Math.max(...boxes.map((b) => b.y + b.h));
  return { width, height, boxes, edges };
}

const shortName = (project) => project.split('/').pop();

// GitLab shows the pipeline id (the last segment of its URL), not the project-scoped iid.
export function pipelineNumber(node) {
  const m = /\/pipelines\/(\d+)/.exec(node.webUrl ?? '');
  return m ? m[1] : String(node.iid);
}

export function summarizeChain(root) {
  let pipelines = 0;
  let failed = 0;
  const levels = [];
  const walk = (node, depth) => {
    if (node.kind === 'pipeline') {
      pipelines += 1;
      if (node.status === 'failed') failed += 1;
      (levels[depth] ??= []).push(`${shortName(node.project)} #${pipelineNumber(node)}`);
    }
    for (const c of node.children) walk(c, node.kind === 'pipeline' ? depth + 1 : depth);
  };
  walk(root, 0);
  const line = levels.filter(Boolean).map((l) => l.join(', ')).join(' → ');
  return { pipelines, failed, line };
}
