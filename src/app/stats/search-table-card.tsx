"use client";

import { useMemo, useState } from "react";
import type { SearchTable, SearchTableRow } from "@/lib/stats-types";
import { formatNumber, formatPercent } from "./stats-format";
import { Glyph } from "./stats-icons";

// One Google Search table (queries, pages, countries or devices): every row
// with clicks, impressions, CTR and position side by side, sorted by whichever
// column name was clicked. Details shows every row the server sent.

type SortKey = "clicks" | "impressions" | "ctr" | "position";
type Sort = { key: SortKey; desc: boolean };

const ctr = (row: SearchTableRow) => (row.impressions ? row.clicks / row.impressions : 0);

const COLUMNS: { key: SortKey; label: string; value: (row: SearchTableRow) => number; show: (row: SearchTableRow) => string; extra?: boolean }[] = [
  { key: "clicks", label: "Clicks", value: (row) => row.clicks, show: (row) => formatNumber(row.clicks) },
  { key: "impressions", label: "Impressions", value: (row) => row.impressions, show: (row) => formatNumber(row.impressions) },
  // CTR and position are left out of the card on a phone, where they leave no room for the name.
  { key: "ctr", label: "CTR", value: ctr, show: (row) => formatPercent(ctr(row)), extra: true },
  { key: "position", label: "Position", value: (row) => row.position, show: (row) => row.position.toFixed(1), extra: true },
];

const DEFAULT_SORT: Sort = { key: "clicks", desc: true };

function sortRows(rows: SearchTableRow[], sort: Sort) {
  const value = COLUMNS.find((c) => c.key === sort.key)!.value;
  return [...rows].sort((a, b) => {
    const diff = value(a) - value(b);
    return (sort.desc ? -diff : diff) || b.impressions - a.impressions || a.label.localeCompare(b.label);
  });
}

/** A second click on the same column flips it. A new column starts high to low, except position, where 1 is best. */
const nextSort = (sort: Sort, key: SortKey): Sort =>
  sort.key === key ? { key, desc: !sort.desc } : { key, desc: key !== "position" };

const arrow = (sort: Sort, key: SortKey) => (sort.key === key ? (sort.desc ? " ↓" : " ↑") : "");

export function SearchTableCard({
  title,
  column,
  noun,
  table,
  visible,
  loading,
  error,
  wide,
}: {
  title: string;
  /** Name column heading, such as "Query". */
  column: string;
  noun: [one: string, many: string];
  table?: SearchTable;
  /** Rows shown in the card. */
  visible: number;
  loading: boolean;
  error?: string;
  /** Spans the page instead of half of it. */
  wide?: boolean;
}) {
  const [sort, setSort] = useState<Sort>(DEFAULT_SORT);
  const [details, setDetails] = useState(false);
  const rows = useMemo(() => sortRows(table?.rows ?? [], sort), [table, sort]);
  const shown = rows.slice(0, visible);
  const bar = sort.key === "position" ? null : COLUMNS.find((c) => c.key === sort.key)!.value;
  const max = bar ? Math.max(0, ...rows.map(bar)) : 0;
  const count = table ? `${formatNumber(table.total)} ${table.total === 1 ? noun[0] : noun[1]}` : "";

  return (
    <section className={`stats-card${wide ? " stats-full" : ""}${loading ? " is-loading" : ""}`} aria-label={title}>
      <div className="stats-card-head">
        <h2 className="stats-card-title">{title}</h2>
        <span className="stats-card-count">{count}</span>
      </div>

      <div className="stats-card-body">
        {error ? (
          <div className="stats-empty stats-error">{error}</div>
        ) : rows.length === 0 ? (
          <div className="stats-empty" style={{ minHeight: 336 }}>{loading ? "" : "No searches in this period"}</div>
        ) : (
          <div className="stats-stable" style={{ minHeight: Math.min(visible, 10) * 33 + 30 }}>
            <div className="stats-srow stats-srow-head">
              <span className="stats-srow-label">{column}</span>
              {COLUMNS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className={`${sort.key === c.key ? "is-active" : ""}${c.extra ? " is-extra" : ""}`}
                  title={`Sort by ${c.label === "CTR" ? c.label : c.label.toLowerCase()}`}
                  onClick={() => setSort((s) => nextSort(s, c.key))}
                >
                  {c.label}
                  {arrow(sort, c.key)}
                </button>
              ))}
            </div>
            {shown.map((row) => (
              <div key={row.key} className="stats-srow">
                {bar && max > 0 && <span className="stats-row-bar" style={{ width: `${(bar(row) / max) * 100}%` }} />}
                <span className="stats-srow-label" title={row.label}>{row.label}</span>
                {COLUMNS.map((c) => (
                  <span key={c.key} className={`${sort.key === c.key ? "is-active" : ""}${c.extra ? " is-extra" : ""}`}>{c.show(row)}</span>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {rows.length > visible && (
        <div className="stats-card-foot">
          <button type="button" className="stats-details-btn" onClick={() => setDetails(true)}>
            {Glyph.expand}
            Details
          </button>
        </div>
      )}

      {details && table && (
        <DetailsModal title={title} column={column} rows={rows} total={table.total} sort={sort} onSort={(key) => setSort((s) => nextSort(s, key))} onClose={() => setDetails(false)} />
      )}
    </section>
  );
}

function DetailsModal({
  title,
  column,
  rows,
  total,
  sort,
  onSort,
  onClose,
}: {
  title: string;
  column: string;
  rows: SearchTableRow[];
  total: number;
  sort: Sort;
  onSort: (key: SortKey) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = needle ? rows.filter((row) => row.label.toLowerCase().includes(needle)) : rows;
  return (
    <div className="stats-modal-backdrop" role="presentation" onClick={onClose}>
      <div className="stats-modal" role="dialog" aria-modal="true" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <div className="stats-modal-head">
          <h2>{title}</h2>
          <input className="stats-search" placeholder="Search" value={query} onChange={(event) => setQuery(event.target.value)} autoFocus />
          <button type="button" className="stats-icon-btn" onClick={onClose} aria-label="Close">{Glyph.close}</button>
        </div>
        {rows.length < total && (
          <p className="stats-note" style={{ padding: "10px 16px 0" }}>
            Google sent {formatNumber(total)} rows. These are the {formatNumber(rows.length)} with the most clicks, then impressions.
          </p>
        )}
        <div className="stats-modal-body">
          <table className="stats-table">
            <thead>
              <tr>
                <th>{column}</th>
                {COLUMNS.map((c) => (
                  <th key={c.key} aria-sort={sort.key === c.key ? (sort.desc ? "descending" : "ascending") : undefined}>
                    <button type="button" className={`stats-th-sort${sort.key === c.key ? " is-active" : ""}`} onClick={() => onSort(c.key)}>
                      {c.label}
                      {arrow(sort, c.key)}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <tr key={row.key}>
                  <td className="stats-td-name">{row.label}</td>
                  {COLUMNS.map((c) => <td key={c.key}>{c.show(row)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
