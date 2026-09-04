/**
 * A shortened id with a copy button that appears on hover and copies the
 * full value. Every list that abbreviates an id renders this, so the full
 * value is always one hover away rather than only on the detail page. The
 * default abbreviation is the run id treatment; batch and bulk lists pass
 * their own via `short`, and a caller that shows the id in full passes the
 * identity function.
 *
 * The copy button sits beside the link rather than inside it, and stops
 * propagation, so rows that navigate on click still navigate everywhere else.
 * On a coarse pointer there is no hover, so the button stays visible.
 */
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

/** Head and tail of a run id. Run ids are time ordered, so the tail carries the difference. */
export function shortRunId(runId: string): string {
  return runId.length <= 16 ? runId : `${runId.slice(0, 4)}…${runId.slice(-8)}`;
}

/**
 * The copy affordance on its own, for surfaces that already render the id
 * their own way (page titles, card headers). Hidden until hover on a fine
 * pointer, which needs a `group/id` class on an ancestor; always visible on
 * a coarse pointer.
 */
export function CopyButton({ value, className }: { value: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      title={`Copy ${value}`}
      aria-label={`Copy ${value}`}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        void navigator.clipboard?.writeText(value);
        setCopied(true);
      }}
      className={cn(
        "shrink-0 text-muted-foreground hover:text-foreground",
        "fine:opacity-0 fine:transition-opacity fine:group-hover/id:opacity-100 fine:focus-visible:opacity-100",
        copied && "fine:opacity-100",
        className
      )}
    >
      {copied ? (
        <Check className="h-3 w-3 text-status-success" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}

export function RunId({
  id,
  to,
  short = shortRunId,
  className,
  linkClassName,
}: {
  id: string;
  /** Render the id as a link to this route. Without it, plain text. */
  to?: string;
  /** How to abbreviate. Defaults to the run id treatment. */
  short?: (id: string) => string;
  className?: string;
  linkClassName?: string;
}) {
  const label = short(id);
  return (
    <span className={cn("group/id inline-flex items-center gap-1", className)}>
      {to === undefined ? (
        <span className="font-mono" title={id}>
          {label}
        </span>
      ) : (
        <Link
          to={to}
          title={id}
          onClick={(e) => e.stopPropagation()}
          className={cn("font-mono hover:underline", linkClassName)}
        >
          {label}
        </Link>
      )}
      <CopyButton value={id} />
    </span>
  );
}
