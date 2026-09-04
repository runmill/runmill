/**
 * What a table row becomes when there are no columns to put it in.
 *
 * A dense table is the right shape for comparing many rows at a glance and the
 * wrong shape for a 360px screen, where eleven columns become eleven characters
 * each. The card keeps the same row and the same fields, stacked: an identity
 * line, a status beside it, and the remaining columns as labelled pairs, so
 * nothing is dropped, only re-laid.
 *
 * This is presentation only. The page above it filters, selects, and polls
 * exactly as it does for the table, and both read the same rows out of the same
 * URL state, so which one is on screen never changes what the screen means.
 */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

/** One labelled value from the row, shown as a pair under the title. */
export interface CardField {
  label: string;
  value: ReactNode;
  /** Give the value the full width, for anything long like an error or a key. */
  wide?: boolean;
}

/** The list wrapper. Hidden from `md` up, where the table takes over. */
export function CardList({
  children,
  className,
  listRef,
}: {
  children: ReactNode;
  className?: string;
  /** The `<ul>` itself, for a virtualizer that measures where the list starts. */
  listRef?: (el: HTMLUListElement | null) => void;
}) {
  return (
    <ul
      ref={listRef}
      className={cn("divide-y divide-border/60 border-t border-border md:hidden", className)}
    >
      {children}
    </ul>
  );
}

export function RecordCard({
  to,
  title,
  subtitle,
  trailing,
  leading,
  fields,
  actions,
  className,
  measureRef,
  index,
}: {
  /** Opens this route when the card body is tapped. */
  to?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  /** Sits at the end of the title line, for a status chip. */
  trailing?: ReactNode;
  /** Sits before the title, for a selection checkbox. */
  leading?: ReactNode;
  fields?: CardField[];
  /** Buttons under the fields, outside the tappable body. */
  actions?: ReactNode;
  className?: string;
  /** Set together with `index` when a virtualized list measures the card. */
  measureRef?: (el: Element | null) => void;
  index?: number;
}) {
  const body = (
    <>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">{title}</div>
        {trailing !== undefined && <div className="shrink-0">{trailing}</div>}
      </div>
      {subtitle !== undefined && <div className="mt-0.5 min-w-0">{subtitle}</div>}
      {fields !== undefined && fields.length > 0 && (
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
          {fields.map((field) => (
            <div
              key={field.label}
              className={cn("min-w-0", field.wide === true && "col-span-2")}
            >
              <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">
                {field.label}
              </dt>
              <dd className="min-w-0 truncate text-xs">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );

  return (
    <li ref={measureRef} data-index={index} className={cn("px-3 py-3", className)}>
      <div className="flex items-start gap-3">
        {leading !== undefined && <div className="shrink-0 pt-0.5">{leading}</div>}
        {to === undefined ? (
          <div className="min-w-0 flex-1">{body}</div>
        ) : (
          <Link to={to} className="min-w-0 flex-1">
            {body}
          </Link>
        )}
      </div>
      {actions !== undefined && (
        <div className="mt-2 flex flex-wrap items-center gap-2">{actions}</div>
      )}
    </li>
  );
}
