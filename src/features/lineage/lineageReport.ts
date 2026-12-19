import { t } from '../../util/i18n.ts';
import type { Lineage, LineageEdge } from '../../analyzer/protocol.ts';

/** How many column edges the report renders before summarizing the rest. */
const MAX_EDGE_ROWS = 500;

interface DetailedEdge extends LineageEdge {
  readonly type?: string;
  readonly transform?: string;
  readonly condition?: string;
}

/** The table part of a column id such as `schema.table.column`. */
function tableOfColumn(id: string): string | undefined {
  const parts = id.split('.');
  if (parts.length < 2) {
    return undefined;
  }
  return parts.slice(0, -1).join('.');
}

function escapeMermaidLabel(text: string): string {
  return text.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeCell(text: string | undefined): string {
  if (!text) {
    return '';
  }
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Renders a lineage graph as a Markdown report: a table-level Mermaid diagram plus the column-level
 * edges. Pure so the graph shaping can be unit-tested without VS Code.
 */
export function renderLineageReport(lineage: Lineage): string {
  const edges = lineage.edges as readonly DetailedEdge[];
  const tables = new Set<string>();
  for (const node of lineage.nodes) {
    tables.add(node.id);
  }
  for (const edge of edges) {
    const from = tableOfColumn(edge.from);
    const to = tableOfColumn(edge.to);
    if (from) {
      tables.add(from);
    }
    if (to) {
      tables.add(to);
    }
  }

  const tableNames = [...tables].sort();
  const mermaidIds = new Map(tableNames.map((name, index) => [name, `t${index}`]));
  const tableEdges = new Map<string, string>();
  for (const edge of edges) {
    const from = tableOfColumn(edge.from);
    const to = tableOfColumn(edge.to);
    if (!from || !to || from === to) {
      continue;
    }
    const key = `${from}\u0000${to}`;
    if (!tableEdges.has(key)) {
      tableEdges.set(key, `${mermaidIds.get(from)} --> ${mermaidIds.get(to)}`);
    }
  }

  const lines: string[] = [];
  lines.push(`# ${t('SQL Lineage')}`, '');
  lines.push(t('{0} table(s), {1} column edge(s)', tableNames.length, edges.length), '');

  if (tableNames.length > 0) {
    lines.push(`## ${t('Table graph')}`, '', '```mermaid', 'flowchart LR');
    for (const name of tableNames) {
      lines.push(`  ${mermaidIds.get(name)}["${escapeMermaidLabel(name)}"]`);
    }
    for (const edge of tableEdges.values()) {
      lines.push(`  ${edge}`);
    }
    lines.push('```', '');
  }

  if (edges.length > 0) {
    lines.push(`## ${t('Column lineage')}`, '');
    lines.push(`| ${t('From')} | ${t('To')} | ${t('Type')} | ${t('Transform')} | ${t('Condition')} |`);
    lines.push('| --- | --- | --- | --- | --- |');
    const shown = edges.slice(0, MAX_EDGE_ROWS);
    for (const edge of shown) {
      lines.push(
        `| ${escapeCell(edge.from)} | ${escapeCell(edge.to)} | ${escapeCell(edge.type)} ` +
          `| ${escapeCell(edge.transform)} | ${escapeCell(edge.condition)} |`,
      );
    }
    if (edges.length > shown.length) {
      lines.push('', t('Showing the first {0} of {1} column edges.', shown.length, edges.length));
    }
  }

  return lines.join('\n');
}
