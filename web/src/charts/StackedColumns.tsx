import { scaleLinear } from 'd3-scale';
import { useState } from 'react';
import { ChartTooltip } from '../components/ChartCard.tsx';
import { useElementWidth } from '../hooks/useElementWidth.ts';
import { money, moneyAxis } from '../lib/format.ts';
import { columnPath } from './ColumnChart.tsx';

export interface Series {
  key: string;
  name: string;
  /** CSS color. Series are stacked in this order, the first on the baseline. */
  color: string;
}

export interface StackedColumn {
  key: string;
  label: string;
  title: string;
  /** Said in the tooltip and to assistive tech, for example "part of the month". */
  note?: string;
  values: Record<string, number>;
}

const MARGIN = { top: 22, right: 8, bottom: 26, left: 54 };
const MAX_BAR = 24;
const GAP = 2;

/** Columns split into two or three parts, with a legend, a tooltip and arrow-key reading. */
export function StackedColumns({ series, columns, height = 240, ariaLabel }: { series: Series[]; columns: StackedColumn[]; height?: number; ariaLabel: string }) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const innerW = Math.max(120, width - MARGIN.left - MARGIN.right);
  const innerH = height - MARGIN.top - MARGIN.bottom;
  const band = innerW / Math.max(1, columns.length);
  const barWidth = Math.min(MAX_BAR, band - 4);
  const totals = columns.map((c) => series.reduce((sum, s) => sum + (c.values[s.key] ?? 0), 0));
  const peak = Math.max(1, ...totals);
  const y = scaleLinear().domain([0, peak]).nice(4).range([innerH, 0]);
  const center = (i: number) => band * i + band / 2;
  const active = hover !== null ? columns[hover] : undefined;

  return (
    <div>
      <div className="legend" style={{ marginBottom: 8 }}>
        {series.map((s) => (
          <span className="legend-item" key={s.key}><span className="key-box" style={{ color: s.color }} />{s.name}</span>
        ))}
      </div>
      <div className="chart" ref={ref}>
        <svg
          height={height}
          role="img"
          tabIndex={0}
          aria-label={`${ariaLabel} Use the arrow keys to read each value.`}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') setHover(Math.min(columns.length - 1, (hover ?? -1) + 1));
            else if (event.key === 'ArrowLeft') setHover(Math.max(0, (hover ?? columns.length) - 1));
            else if (event.key === 'Escape') setHover(null);
            else return;
            event.preventDefault();
          }}
          onBlur={() => setHover(null)}
        >
          <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
            {y.ticks(4).map((tick) => (
              <g key={tick} transform={`translate(0,${y(tick)})`}>
                <line className={tick === 0 ? 'base-line' : 'grid-line'} x2={innerW} />
                <text className="axis-text" x={-10} dy="0.32em" textAnchor="end">{moneyAxis(tick)}</text>
              </g>
            ))}
            {columns.map((column, i) => {
              const parts = series.filter((s) => (column.values[s.key] ?? 0) > 0);
              let below = 0;
              return (
                <g key={column.key} opacity={hover === null || hover === i ? 1 : 0.45}>
                  {parts.map((s, p) => {
                    const bottom = y(below) - (p > 0 ? GAP : 0);
                    below += column.values[s.key]!;
                    const barHeight = Math.max(1, bottom - y(below));
                    const x = center(i) - barWidth / 2;
                    const top = bottom - barHeight;
                    // Only the free end is rounded.
                    return p === parts.length - 1
                      ? <path key={s.key} d={columnPath(x, top, barWidth, barHeight)} fill={s.color} />
                      : <rect key={s.key} x={x} y={top} width={barWidth} height={barHeight} fill={s.color} />;
                  })}
                  <text className="axis-text" x={center(i)} y={innerH + 19} textAnchor="middle">{column.label}</text>
                </g>
              );
            })}
            <rect
              width={innerW}
              height={innerH}
              fill="transparent"
              onPointerMove={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                setHover(Math.max(0, Math.min(columns.length - 1, Math.floor((event.clientX - box.left) / band))));
              }}
              onPointerLeave={() => setHover(null)}
            />
          </g>
        </svg>
        {active && hover !== null ? (
          <ChartTooltip
            x={MARGIN.left + center(hover)}
            y={MARGIN.top + y(totals[hover]!)}
            title={active.note ? `${active.title} (${active.note})` : active.title}
            rows={[
              ...series.map((s) => ({ label: s.name, value: money(active.values[s.key] ?? 0), color: s.color })),
              { label: 'Total', value: money(totals[hover]!) },
            ]}
          />
        ) : null}
      </div>
    </div>
  );
}
